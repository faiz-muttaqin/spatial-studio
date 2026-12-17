import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { registerBundledLocales } from '@pascal-app/editor/locales'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ModelImportsPanel } from '../components/model-imports'
import type { ImportJobState, ImportJobSummary, ImportJobView, ImportLimits } from './import-client'
import { FakeUploadRequest, json, routeFetch } from './import-test-doubles'

/**
 * The import screen in a DOM, against a scripted server: `GET/POST /api/imports`, the job and
 * reissue routes through `fetch`, and each file's body through a fake `XMLHttpRequest`.
 */

const KiB = 1024
const LIMITS: ImportLimits = {
  maxFileBytes: 64 * KiB,
  maxJobBytes: 100 * KiB,
  maxFilesPerJob: 2,
  uploadTokenTtlMs: 15 * 60_000,
}

const summary = (
  id: string,
  state: ImportJobState,
  primaryPath: string,
  error: string | null = null,
): ImportJobSummary => ({
  id,
  state,
  profile: 'balanced',
  error: error ? { code: error, detail: null } : null,
  createdAt: Date.UTC(2026, 11, 17, 9, 30),
  updatedAt: 0,
  expiresAt: null,
  primaryPath,
  fileCount: 1,
  bytes: 10,
})

let dom: Window
let root: Root | null = null
let container: HTMLElement
let restoreFetch = () => {}
const previous: Record<string, unknown> = {}
const GLOBALS = [
  'window',
  'document',
  'navigator',
  'Element',
  'HTMLElement',
  'HTMLInputElement',
  'Event',
  'MouseEvent',
  'XMLHttpRequest',
  'IS_REACT_ACT_ENVIRONMENT',
] as const

beforeAll(() => registerBundledLocales())

beforeEach(() => {
  dom = new Window({ url: 'http://127.0.0.1/' })
  for (const key of GLOBALS) previous[key] = (globalThis as Record<string, unknown>)[key]
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    Event: dom.Event,
    MouseEvent: dom.MouseEvent,
    XMLHttpRequest: FakeUploadRequest,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  FakeUploadRequest.made = []
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container as never)
})

afterEach(async () => {
  if (root) await act(async () => (root as Root).unmount())
  root = null
  restoreFetch()
  restoreFetch = () => {}
  Object.assign(globalThis, previous)
  await dom.happyDOM.close()
})

async function render(routes: Parameters<typeof routeFetch>[0]) {
  const routed = routeFetch(routes)
  restoreFetch = routed.restore
  await act(async () => {
    root = createRoot(container)
    root.render(<ModelImportsPanel />)
  })
  await settle()
  return routed
}

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)))
const text = () => container.textContent ?? ''

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 50; i++) {
    if (check()) return
    await settle()
  }
  throw new Error(`timed out waiting for ${what}; page says: ${text()}`)
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label,
  )
  if (!found) throw new Error(`no button "${label}" in: ${text()}`)
  return found as HTMLButtonElement
}

async function click(target: Element) {
  await act(async () => {
    target.dispatchEvent(new dom.MouseEvent('click', { bubbles: true }) as unknown as Event)
  })
  await settle()
}

async function pick(files: File[]) {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement
  Object.defineProperty(input, 'files', { value: files, configurable: true })
  await act(async () => {
    input.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event)
  })
  await settle()
}

const fileOf = (name: string, bytes: number) => new File([new Uint8Array(bytes)], name)

describe('the import screen', () => {
  test('lists recent imports and says plainly when conversion is unavailable', async () => {
    await render([
      (request) =>
        new URL(request.url).pathname === '/api/imports'
          ? json({
              jobs: [
                summary('job1111111111111', 'failed', 'lamp.step', 'isolation_unavailable'),
                summary('job2222222222222', 'review_ready', 'desk.dwg'),
                summary('job3333333333333', 'failed', 'sofa.ifc', 'manifest_mismatch'),
              ],
              limits: LIMITS,
            })
          : undefined,
    ])
    const page = text()
    expect(page).toContain('Up to 2 files and 100 KiB per import.')
    expect(page).toContain('Conversion is not yet available on this server')
    expect(page).toContain('lamp.step')
    expect(page).toContain('Not converted · ')
    expect(page).toContain('Ready for review · ')
    expect(page).toContain('Failed · ')
  })

  test('says why the list could not load, and that there is nothing yet when empty', async () => {
    await render([() => json({ error: 'unauthorized' }, 401)])
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Sign in again, then retry.',
    )
    restoreFetch()
    await act(async () => (root as Root).unmount())
    await render([() => json({ jobs: [], limits: LIMITS })])
    expect(text()).toContain('No imports yet.')
  })

  test('checks a selection against the server limits before declaring', async () => {
    const routed = await render([() => json({ jobs: [], limits: LIMITS })])
    await pick([fileOf('a.obj', KiB), fileOf('b.mtl', KiB), fileOf('c.png', KiB)])
    expect(text()).toContain('You chose 3 files; one import takes at most 2.')
    expect(button('Start import').disabled).toBe(true)
    await pick([fileOf('big.step', 70 * KiB)])
    expect(text()).toContain('big.step is 70 KiB; each file may be at most 64 KiB.')
    expect(button('Start import').disabled).toBe(true)
    expect(routed.calls.filter((call) => call.method === 'POST')).toHaveLength(0)
  })

  test('declares, uploads with progress and no layout shift, and retries an expired link', async () => {
    const jobId = 'jobaaaaaaaaaaaaa'
    const files: ImportJobView['files'] = [
      { id: 'filemodel0000000', path: 'model.obj', role: 'dependency', bytes: 40 * KiB },
      { id: 'filetexture00000', path: 'texture.png', role: 'primary', bytes: 20 * KiB },
    ].map((file) => ({ ...file, state: 'staging', sha256: null, upload: null }))
    const view = (state: ImportJobState): ImportJobView => ({
      id: jobId,
      state,
      profile: 'preserve-detail',
      manifestSha256: null,
      error: null,
      createdAt: 0,
      updatedAt: 0,
      expiresAt: null,
      files,
    })
    const issued = (fileId: string, path: string, bytes: number, n = 0) => ({
      uploadId: `up${n}${fileId.slice(4, 17)}`,
      fileId,
      path,
      role: 'primary',
      bytes,
      token: `token-${n}-${fileId}`,
      expiresAt: 0,
      url: `/api/imports/uploads/up${n}${fileId.slice(4, 17)}`,
    })
    let declared: unknown = null
    const routed = await render([
      async (request) => {
        const path = new URL(request.url).pathname
        if (path === '/api/imports' && request.method === 'GET')
          return json({ jobs: [], limits: LIMITS })
        if (path === '/api/imports' && request.method === 'POST') {
          declared = await request.json()
          return json(
            {
              job: { id: jobId, state: 'uploading', expiresAt: 0 },
              uploads: [
                issued('filemodel0000000', 'model.obj', 40 * KiB),
                issued('filetexture00000', 'texture.png', 20 * KiB),
              ],
            },
            201,
          )
        }
        if (path === `/api/imports/${jobId}/uploads`)
          return json({ upload: issued('filemodel0000000', 'model.obj', 40 * KiB, 1) }, 201)
        if (path === `/api/imports/${jobId}`) return json({ job: view('uploading') })
      },
    ])
    await pick([fileOf('model.obj', 40 * KiB), fileOf('texture.png', 20 * KiB)])
    const radios = container.querySelectorAll('input[type="radio"]')
    await click(radios[1] as Element)
    await act(async () => {
      const select = container.querySelector('select') as HTMLSelectElement
      select.value = 'preserve-detail'
      select.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event)
    })
    await click(button('Start import'))
    await until(() => FakeUploadRequest.made.length === 1, 'the first body')
    expect(declared).toEqual({
      profile: 'preserve-detail',
      files: [
        { path: 'model.obj', role: 'dependency', bytes: 40 * KiB },
        { path: 'texture.png', role: 'primary', bytes: 20 * KiB },
      ],
    })

    const row = (name: string) =>
      [...container.querySelectorAll('li')].find((li) =>
        li.textContent?.startsWith(name),
      ) as Element
    const shape = (li: Element) => [...li.children].map((child) => child.tagName).join(',')
    const waitingShape = shape(row('texture.png'))
    expect(row('texture.png').textContent).toContain('Waiting to send')

    const first = FakeUploadRequest.made[0] as FakeUploadRequest
    await first.sent
    expect(first.headers.authorization).toBe('Bearer token-0-filemodel0000000')
    await act(async () => first.progress(20 * KiB, 40 * KiB))
    expect(row('model.obj').textContent).toContain('Sending 20 KiB of 40 KiB')
    const bar = row('model.obj').querySelector('[role="progressbar"]') as Element
    expect(bar.getAttribute('aria-valuenow')).toBe('50')
    expect(shape(row('model.obj'))).toBe(waitingShape)

    await act(async () => first.respond(401, { error: 'token_expired' }))
    await until(() => FakeUploadRequest.made.length === 2, 'the second body')
    expect(row('model.obj').textContent).toContain('The upload link expired or was already used.')

    const second = FakeUploadRequest.made[1] as FakeUploadRequest
    await second.sent
    await act(async () => second.respond(201, { job: { id: jobId, state: 'uploading' } }))
    await settle()
    expect(row('texture.png').textContent).toContain('Received')
    expect(shape(row('texture.png'))).toBe(waitingShape)

    await click(button('Try again'))
    await until(() => FakeUploadRequest.made.length === 3, 'the retried body')
    const reissue = routed.calls.find((call) => call.url.endsWith(`/${jobId}/uploads`))
    expect(await reissue?.json()).toEqual({ fileId: 'filemodel0000000' })
    const third = FakeUploadRequest.made[2] as FakeUploadRequest
    await third.sent
    expect(third.headers.authorization).toBe('Bearer token-1-filemodel0000000')
    await act(async () => third.respond(201, { job: { id: jobId, state: 'queued' } }))
    await settle()
    expect(row('model.obj').textContent).toContain('Received')
  })

  test('cancels a job that still takes files, then offers no cancel', async () => {
    const jobId = 'jobccccccccccccc'
    let state: ImportJobState = 'uploading'
    const job = (): ImportJobView => ({
      id: jobId,
      state,
      profile: 'balanced',
      manifestSha256: null,
      error: null,
      createdAt: 0,
      updatedAt: 0,
      expiresAt: null,
      files: [
        {
          id: 'filecccccccccccc',
          path: 'pump.step',
          role: 'primary',
          bytes: 10,
          state: state === 'cancelled' ? 'deleted' : 'staging',
          sha256: null,
          upload: null,
        },
      ],
    })
    const routed = await render([
      (request) => {
        const path = new URL(request.url).pathname
        if (path === '/api/imports')
          return json({ jobs: [summary(jobId, 'uploading', 'pump.step')], limits: LIMITS })
        if (path === `/api/imports/${jobId}` && request.method === 'DELETE') {
          state = 'cancelled'
          return json({ job: { id: jobId, state } })
        }
        if (path === `/api/imports/${jobId}`) return json({ job: job() })
      },
    ])
    const opener = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('pump.step'),
    ) as Element
    await click(opener)
    await until(() => text().includes('Uploading'), 'the job view')
    expect(text()).toContain('Not received yet')
    await click(button('Cancel import'))
    await until(() => text().includes('Cancelled'), 'the cancelled state')
    expect(routed.calls.some((call) => call.method === 'DELETE')).toBe(true)
    expect(text()).toContain('Removed')
    expect(text()).not.toContain('Cancel import')
    expect(dom.document.activeElement?.getAttribute('aria-label')).toBe('Refresh this import')
  })

  test('a job that reached review shows that state and that publishing is not here yet', async () => {
    const jobId = 'jobrrrrrrrrrrrrr'
    await render([
      (request) => {
        const path = new URL(request.url).pathname
        if (path === '/api/imports')
          return json({ jobs: [summary(jobId, 'review_ready', 'stair.dwg')], limits: LIMITS })
        if (path === `/api/imports/${jobId}`)
          return json({
            job: {
              ...summary(jobId, 'review_ready', 'stair.dwg'),
              manifestSha256: 'a'.repeat(64),
              files: [
                {
                  id: 'filerrrrrrrrrrrr',
                  path: 'stair.dwg',
                  role: 'primary',
                  bytes: 10,
                  state: 'present',
                  sha256: 'b'.repeat(64),
                  upload: null,
                },
              ],
            },
          })
      },
    ])
    await click(
      [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('stair.dwg'),
      ) as Element,
    )
    await until(() => text().includes('Ready for review'), 'the review state')
    expect(text()).toContain('Publishing it to the library is not available here yet.')
    expect(text()).not.toContain('Cancel import')
    await click(button('All imports'))
    expect(text()).toContain('Recent imports')
  })

  test('every control is a native, focusable element with a visible focus style', async () => {
    await render([
      () => json({ jobs: [summary('jobfffffffffffff', 'queued', 'a.step')], limits: LIMITS }),
    ])
    await pick([fileOf('a.step', KiB), fileOf('b.png', KiB)])
    const controls = [...container.querySelectorAll('button, select, input:not([type="file"])')]
    expect(controls.length).toBeGreaterThan(5)
    for (const control of controls) {
      expect(control.getAttribute('tabindex')).not.toBe('-1')
      expect(control.className).toContain('focus-visible:outline')
    }
    const fileInput = container.querySelector('input[type="file"]') as Element
    expect(fileInput.getAttribute('tabindex')).toBe('-1')
  })
})
