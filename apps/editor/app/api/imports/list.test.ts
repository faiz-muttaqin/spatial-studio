import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IMPORT_LIMITS } from '../../../../../packages/mcp/src/imports/contract'
import { ImportUploadStore } from '../../../../../packages/mcp/src/imports/upload/store'
import { issueSession, SESSION_COOKIE } from '../../../lib/self-host-auth'
import { __setImportUploadStoreForTests } from './_lib/store'
import * as createRoute from './route'

/**
 * `GET /api/imports` against a real upload store on a password-protected host with a scene API
 * token, the way the VM runs: each credential lists only the jobs it declared.
 */

const ORIGIN = 'https://pascal.example'
const SCENE_TOKEN = 'scene-api-token-for-list-tests'
const KEYS = ['PASCAL_ADMIN_PASSWORD', 'PASCAL_SCENE_API_TOKEN', 'PASCAL_AUTH'] as const
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))

let dir = ''
let store: ImportUploadStore | null = null

beforeAll(() => {
  process.env.PASCAL_ADMIN_PASSWORD = 'secret'
  process.env.PASCAL_SCENE_API_TOKEN = SCENE_TOKEN
  delete process.env.PASCAL_AUTH
})

afterAll(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

afterEach(() => {
  __setImportUploadStoreForTests(null)
  store?.close()
  store = null
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

async function useStore() {
  dir = mkdtempSync(join(tmpdir(), 'imports-list-'))
  store = await ImportUploadStore.open({
    databasePath: join(dir, 'pascal.db'),
    freeBytes: async () => 1024 ** 4,
    log: () => {},
  })
  __setImportUploadStoreForTests(store)
  return store
}

const session = () => ({ cookie: `${SESSION_COOKIE}=${issueSession()}` })
const sceneBearer = { authorization: `Bearer ${SCENE_TOKEN}` }

const list = (headers: Record<string, string>) =>
  createRoute.GET(
    new Request(`${ORIGIN}/api/imports`, { headers: { host: 'pascal.example', ...headers } }),
  )

async function declare(headers: Record<string, string>, path: string) {
  const response = await createRoute.POST(
    new Request(`${ORIGIN}/api/imports`, {
      method: 'POST',
      headers: { host: 'pascal.example', 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ profile: 'balanced', files: [{ path, role: 'primary', bytes: 4 }] }),
    }),
  )
  expect(response.status).toBe(201)
  return (await response.json()) as { job: { id: string }; uploads: { token: string }[] }
}

type Listed = { jobs: { id: string; primaryPath: string; state: string }[]; limits: unknown }

describe('listing recent imports', () => {
  test('each credential sees only the jobs it declared, newest first', async () => {
    await useStore()
    const first = await declare(session(), 'first.step')
    const agent = await declare(sceneBearer, 'agent.dwg')
    const second = await declare(session(), 'second.ifc')

    const bySession = await list(session())
    expect(bySession.status).toBe(200)
    expect(bySession.headers.get('cache-control')).toBe('no-store')
    const sessionBody = (await bySession.json()) as Listed
    expect(sessionBody.jobs.map((job) => [job.primaryPath, job.state])).toEqual([
      ['second.ifc', 'uploading'],
      ['first.step', 'uploading'],
    ])
    expect(sessionBody.jobs.map((job) => job.id)).toEqual([second.job.id, first.job.id])

    const byAgent = (await (await list(sceneBearer)).json()) as Listed
    expect(byAgent.jobs.map((job) => job.id)).toEqual([agent.job.id])

    const raw = JSON.stringify([sessionBody, byAgent])
    for (const created of [first, agent, second])
      for (const upload of created.uploads) expect(raw).not.toContain(upload.token)
  })

  test('answers the server limits the browser checks a selection against', async () => {
    await useStore()
    const body = (await (await list(session())).json()) as Listed
    expect(body.jobs).toEqual([])
    expect(body.limits).toEqual({ ...IMPORT_LIMITS })
  })

  test('needs the session or the scene token; an upload capability is not one', async () => {
    await useStore()
    const created = await declare(session(), 'model.step')
    expect((await list({})).status).toBe(401)
    expect((await list({ authorization: 'Bearer not-the-scene-token' })).status).toBe(401)
    expect((await list({ authorization: `Bearer ${created.uploads[0]?.token}` })).status).toBe(401)
  })
})
