import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSceneOperations } from '@pascal-app/mcp/operations'
import { SqliteSceneStore } from '@pascal-app/mcp/storage'
import { NextRequest } from 'next/server'
import { sceneShareView, setSceneShared, shareFile } from './scene-sharing'
import { issueSession, SESSION_COOKIE } from './self-host-auth'

/**
 * The share link on a password-protected host: the owner picks what it opens, the choice is kept
 * on the server, and a visitor holding the link can neither widen it nor write to the project.
 */

const ORIGIN = 'https://pascal.example'
const SCENE = 'shared-house'
const KEYS = [
  'PASCAL_DB_PATH',
  'PASCAL_DATA_DIR',
  'PASCAL_ADMIN_PASSWORD',
  'PASCAL_SCENE_API_TOKEN',
  'PASCAL_AUTH',
] as const
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))
const dir = mkdtempSync(join(tmpdir(), 'scene-share-route-'))
let store: SqliteSceneStore

beforeAll(async () => {
  for (const key of KEYS) delete process.env[key]
  process.env.PASCAL_DB_PATH = join(dir, 'pascal.db')
  process.env.PASCAL_ADMIN_PASSWORD = 'placeholder-admin-password'
  const storeServer = await import('./scene-store-server')
  storeServer.__resetSceneStoreForTests()
  store = new SqliteSceneStore({ env: process.env })
  storeServer.__setSceneStoreForTests(store, createSceneOperations({ store }))
  await store.save({
    id: SCENE,
    name: 'Shared house',
    projectId: null,
    graph: { nodes: { n1: { id: 'n1', type: 'qa:box' } }, rootNodeIds: ['n1'] } as never,
  })
})

beforeEach(() => setSceneShared(SCENE, false))

afterAll(async () => {
  store?.close()
  const storeServer = await import('./scene-store-server')
  storeServer.__resetSceneStoreForTests()
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  rmSync(dir, { recursive: true, force: true })
})

const owner = () => ({ cookie: `${SESSION_COOKIE}=${issueSession()}` })
const visitor = () => ({})
const context = { params: Promise.resolve({ id: SCENE }) }

function request(path: string, headers: Record<string, string>, method = 'GET', body?: unknown) {
  return new NextRequest(`${ORIGIN}${path}`, {
    method,
    headers: { host: 'pascal.example', 'content-type': 'application/json', ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
}

async function share(headers: Record<string, string>, body?: unknown) {
  const route = await import('../app/api/scenes/[id]/share/route')
  const path = `/api/scenes/${SCENE}/share`
  const response = body
    ? await route.POST(request(path, headers, 'POST', body), context)
    : await route.GET(request(path, headers), context)
  return { status: response.status, body: await response.json() }
}

test('a new link is walk-only unless the owner opens the full viewer', async () => {
  expect((await share(owner())).body).toEqual({ shared: false, view: null })
  expect((await share(owner(), { shared: true })).body).toEqual({ shared: true, view: 'walk' })
  expect(await sceneShareView(SCENE)).toBe('walk')

  await share(owner(), { shared: true, view: 'full' })
  // Turning on a link that is already on keeps the owner's choice.
  expect((await share(owner(), { shared: true })).body).toEqual({ shared: true, view: 'full' })
  expect((await share(owner())).body).toEqual({ shared: true, view: 'full' })

  expect((await share(owner(), { shared: false })).body).toEqual({ shared: false, view: null })
  expect((await share(owner(), { shared: true })).body.view).toBe('walk')
  expect((await share(owner(), { shared: true, view: 'edit' })).status).toBe(400)
})

test('a link shared before views existed keeps opening the full viewer', async () => {
  await setSceneShared(SCENE, true)
  writeFileSync(shareFile(SCENE), '')
  expect(await sceneShareView(SCENE)).toBe('full')
})

test('a visitor cannot change the link or the project', async () => {
  await share(owner(), { shared: true, view: 'walk' })
  expect((await share(visitor(), { shared: true, view: 'full' })).status).toBe(401)
  expect((await share(visitor(), { shared: false })).status).toBe(401)

  const scene = await import('../app/api/scenes/[id]/route')
  const path = `/api/scenes/${SCENE}`
  const graph = { nodes: {}, rootNodeIds: [] }
  const writes = [
    await scene.PUT(request(path, visitor(), 'PUT', { graph, force: true }), context),
    await scene.PATCH(request(path, visitor(), 'PATCH', { name: 'Taken over' }), context),
    await scene.DELETE(request(path, visitor(), 'DELETE'), context),
  ]
  expect(writes.map((response) => response.status)).toEqual([401, 401, 401])

  expect(await sceneShareView(SCENE)).toBe('walk')
  const stored = await store.load(SCENE)
  expect(stored).toMatchObject({ name: 'Shared house', version: 1 })
})
