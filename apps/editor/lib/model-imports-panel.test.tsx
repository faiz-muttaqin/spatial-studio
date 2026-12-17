import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import type { AssetInput } from '@pascal-app/core'
import { registerBundledLocales } from '@pascal-app/editor/locales'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ModelImportsPanel } from '../components/model-imports'
import type {
  ImportJobState,
  ImportJobSummary,
  ImportJobView,
  ImportLimits,
  ImportReviewView,
} from './import-client'
import { FakeUploadRequest, json, routeFetch } from './import-test-doubles'

/**
 * The import screen in a DOM, against a scripted server: `GET/POST /api/imports`, the job,
 * reissue, publish and workspace item routes through `fetch`, and each file's body through a fake
 * `XMLHttpRequest`. Showing and placing an item are the Items panel's: recorded here.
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
let shownItems: string[] = []
let placedItems: AssetInput[] = []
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
  shownItems = []
  placedItems = []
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
    root.render(
      <ModelImportsPanel
        onShowItem={(id) => shownItems.push(id)}
        onPlaceItem={(item) => placedItems.push(item)}
      />,
    )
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
      review: null,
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
      review: null,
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

  describe('review, publish and place', () => {
    const jobId = 'jobrrrrrrrrrrrrr'
    const ITEM_ID = 'item-synthetic-cube'
    const REVIEW: ImportReviewView = {
      publishedItemId: null,
      outputs: [
        {
          path: 'model.glb',
          role: 'master',
          bytes: 2 * KiB,
          sha256: 'c'.repeat(64),
          publishes: true,
          measured: {
            maxBytes: 2 * KiB,
            maxTriangles: 12,
            maxNodes: 1,
            maxPrimitives: 1,
            maxMaterials: 1,
            maxImageSidePx: 0,
            maxTotalImagePixels: 0,
            maxDecodedTextureBytes: 0,
            maxDecodedAccessorBytes: 168,
            maxAnimationChannels: 0,
            maxLoaderArrayBytes: 400,
          },
          bounds: { min: [-0.5, 0, -0.25], max: [0.5, 2, 0.25] },
          preview: {
            state: 'missing',
            reason: 'renderer_unavailable',
            detail: 'no preview renderer is configured',
          },
        },
      ],
      report: {
        units: {
          system: 'mm',
          metresPerUnit: 0.001,
          evidence: 'file-header',
          normalizations: [{ kind: 'scale', value: '0.001' }],
        },
        hierarchy: 'top-level-entities',
        coverage: [
          { kind: 'solid', count: 3, accounting: 'in-output' },
          { kind: 'text', count: 1, accounting: 'reported-dropped' },
        ],
        warnings: [
          { code: 'text_dropped', severity: 'review', message: 'One text entity was not kept.' },
        ],
        truncated: false,
      },
    }
    const ITEM = { id: ITEM_ID, name: 'stair', src: 'artifact://abc' } as unknown as AssetInput

    /** A server holding one reviewed job; `publish` answers the publish route. */
    function server(publish: (attempt: number) => Response | Promise<Response>) {
      let state: ImportJobState = 'review_ready'
      let attempts = 0
      const view = (): ImportJobView => ({
        ...summary(jobId, state, 'stair.dwg'),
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
        review:
          state === 'published'
            ? { publishedItemId: ITEM_ID, outputs: [], report: null }
            : state === 'review_ready' || state === 'publishing'
              ? REVIEW
              : null,
      })
      return {
        setState: (next: ImportJobState) => (state = next),
        routes: [
          async (request: Request) => {
            const path = new URL(request.url).pathname
            if (path === '/api/imports')
              return json({ jobs: [summary(jobId, state, 'stair.dwg')], limits: LIMITS })
            if (path === `/api/imports/${jobId}/publish`) {
              const answer = await publish(++attempts)
              if (answer.ok) state = 'published'
              return answer
            }
            if (path === `/api/imports/${jobId}`) return json({ job: view() })
            if (path === '/api/workspace-items') return json({ items: [ITEM] })
          },
        ],
      }
    }
    const published = (already = false) =>
      json({ job: { id: jobId, state: 'published', itemId: ITEM_ID }, already })

    async function openJob() {
      await click(
        [...container.querySelectorAll('button')].find((b) =>
          b.textContent?.includes('stair.dwg'),
        ) as Element,
      )
      await until(() => text().includes('Ready for review'), 'the review state')
    }

    test("shows the model's admission and the report, with the generic picture and no error", async () => {
      await render(server(() => published()).routes)
      await openJob()
      expect(text()).toContain('Check the converted model below')
      expect(text()).toContain('Full-detail model')
      expect(text()).toContain('Goes into the library')
      expect(text()).toContain('2 KiB · 12 triangles · 1 material')
      expect(text()).toContain('Width 1\u00a0m, height 2\u00a0m, depth 0.5\u00a0m')
      expect(text()).toContain('This server does not draw preview pictures yet')
      const picture = container.querySelector('img') as HTMLImageElement
      expect(picture.getAttribute('src')).toBe('/icons/cube.webp')
      expect(picture.getAttribute('alt')).toBe('')
      expect(text()).toContain('mm, 1 unit = 0.001\u00a0m (read from the file)')
      expect(text()).toContain('One part per top-level object')
      expect(text()).toContain('Corrected scale: 0.001')
      expect(text()).toContain('solid: 3, kept')
      expect(text()).toContain('text: 1, left out, as reported')
      expect(text()).toContain('Check: One text entity was not kept. (text_dropped)')
      expect(container.querySelector('[role="alert"]')).toBeNull()
      expect(text()).not.toContain('Cancel import')
      await click(button('All imports'))
      expect(text()).toContain('Recent imports')
    })

    test('publishes once on a double click, shows publishing then published, and places the item', async () => {
      let answer!: (response: Response) => void
      const { routes } = server(
        () => new Promise<Response>((resolve) => (answer = (r) => resolve(r))),
      )
      const routed = await render(routes)
      await openJob()
      const publish = button('Publish to the library')
      await click(publish)
      await click(publish)
      await until(() => text().includes('Adding to the library'), 'the publishing state')
      expect(button('Publish to the library').disabled).toBe(true)
      const posts = () => routed.calls.filter((call) => call.url.endsWith('/publish'))
      expect(posts()).toHaveLength(1)
      await act(async () => answer(published()))
      await until(() => text().includes('In the library'), 'the published state')
      expect(posts()).toHaveLength(1)
      expect(text()).toContain('The model is in the workspace library.')
      expect(text()).not.toContain('Publish to the library')
      expect(text()).not.toContain('listed once, not twice')
      expect(dom.document.activeElement?.textContent).toBe('Place')
      await click(button('Place'))
      expect(placedItems).toEqual([ITEM])
      await click(button('Show in Workspace'))
      expect(shownItems).toEqual([ITEM_ID])
    })

    test('a library that could not be written can be retried; a job published before says so', async () => {
      const { routes } = server((attempt) =>
        attempt === 1
          ? json({ error: 'publish_failed', detail: 'review_ready', cause: 'internal_error' }, 503)
          : published(true),
      )
      await render(routes)
      await openJob()
      await click(button('Publish to the library'))
      await until(() => !!container.querySelector('[role="alert"]'), 'the refusal')
      expect(text()).toContain(
        'The library could not be written (internal_error). The import is still ready for review: try again.',
      )
      expect(text()).toContain('Ready for review')
      await click(button('Publish to the library'))
      await until(() => text().includes('In the library'), 'the published state')
      expect(text()).toContain('It had been added before, so it is listed once, not twice.')
      expect(container.querySelector('[role="alert"]')).toBeNull()
    })

    test('each other refusal reads plainly', async () => {
      const cases: [Response, string][] = [
        [
          json(
            { error: 'publish_failed', detail: 'failed', cause: 'converter_output_invalid' },
            422,
          ),
          'The converted files changed or were refused when read again (converter_output_invalid), so the import failed and was not added. Start a new import.',
        ],
        [
          json({ error: 'publish_in_progress' }, 409),
          'Another request is already adding this model to the library.',
        ],
        [
          json({ error: 'not_publishable', detail: 'failed' }, 409),
          'Only an import ready for review can be added to the library. This one is: Failed.',
        ],
        [json({ error: 'not_found' }, 404), 'This import no longer exists.'],
        [
          json({ error: 'unauthorized' }, 401),
          'You are not signed in, or your session ended. Sign in again, then retry.',
        ],
      ]
      for (const [response, message] of cases) {
        const { routes } = server(() => response.clone())
        await render(routes)
        await openJob()
        await click(button('Publish to the library'))
        await until(() => !!container.querySelector('[role="alert"]'), message)
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(message)
        await act(async () => (root as Root).unmount())
        root = null
        restoreFetch()
      }
    })

    test('placing an item that left the library says so and places nothing', async () => {
      const { routes, setState } = server(() => published())
      await render([
        (request) =>
          new URL(request.url).pathname === '/api/workspace-items'
            ? json({ items: [] })
            : undefined,
        ...routes,
      ])
      setState('published')
      await click(
        [...container.querySelectorAll('button')].find((b) =>
          b.textContent?.includes('stair.dwg'),
        ) as Element,
      )
      await until(() => text().includes('In the library'), 'the published job')
      await click(button('Place'))
      await until(() => !!container.querySelector('[role="alert"]'), 'the refusal')
      expect(text()).toContain('This item is no longer in the workspace library.')
      expect(placedItems).toEqual([])
    })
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
