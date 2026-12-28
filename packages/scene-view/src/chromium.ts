import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, BrowserContext, Page, Route } from 'playwright-core'
import {
  type PageApi,
  type PageCapture,
  type RenderRequest,
  type RenderResult,
  RenderUnavailableError,
  type SceneRenderer,
} from './protocol'

/**
 * Where the page the driver opens is served from; nothing resolves it, the driver answers it. The
 * page asks the same origin for catalogue models, textures and environments, and for compiled
 * pieces under `/artifacts/`.
 */
const PAGE_ORIGIN = 'http://scene-view.localhost'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.hdr': 'application/octet-stream',
  '.exr': 'application/octet-stream',
  '.svg': 'image/svg+xml',
}

export type ChromiumSceneRendererOptions = {
  /** The Chromium or Chrome binary; Playwright's own install when absent. */
  executablePath?: string
  /** The built page (`dist` of `packages/scene-view-page`) when absent. */
  pageDir?: string
  /**
   * A folder laid out like the editor's `public/` (`items/`, `material/`, `hdri/`) that catalogue
   * models and textures are read from. Without it, or a URL, they are missing from the picture.
   */
  assetsDir?: string
  /** The origin that serves the same files, when the folder is not at hand. */
  assetsUrl?: string
  /** Where compiled pieces (`artifact://<sha256>` in the scene) are read from. */
  artifacts?: { read(sha256: string): Promise<Uint8Array | null> }
  /** A render that takes longer than this is abandoned (default 120 s). */
  timeoutMs?: number
  /** How long a page stays open between pictures (default 5 minutes). */
  idleMs?: number
  /**
   * How many pictures may wait behind the one being drawn (default 1). Past it a request is
   * refused `view_busy` at once, so a client that retries after its own timeout cannot queue
   * renders that starve other sessions.
   */
  maxQueue?: number
  /** Extra browser flags. */
  args?: string[]
  /**
   * Chromium's own process model (a process each for the browser, the GPU and the page) peaks near
   * 170 tasks; in one process it peaks near 75. By default one process is used only where the
   * container's process limit is below 300 (cgroup `pids.max`); a crash then ends the browser,
   * which the next picture starts again. Set it to force either model.
   */
  multiProcess?: boolean
  /** Chromium's sandbox, off by default: a container without capabilities cannot start it. */
  sandbox?: boolean
}

const DEFAULT_TIMEOUT_MS = 120_000
/** A page left unused this long is closed, freeing its memory; the next picture opens a new one. */
const DEFAULT_IDLE_MS = 5 * 60_000
const DEFAULT_MAX_QUEUE = 1
/** Closing a page or the browser is given this long; a hung close is abandoned. */
const CLOSE_MS = 10_000
const LOADING_VIEWPORT = { width: 320, height: 200 }

/**
 * What Chromium inherits: the variables it needs to start and find fonts and a profile folder, and
 * nothing else. The server's own environment holds its token and other secrets.
 */
const BROWSER_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LD_LIBRARY_PATH',
  'FONTCONFIG_FILE',
  'FONTCONFIG_PATH',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
] as const

export function browserEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const key of BROWSER_ENV_KEYS) {
    const value = env[key]
    if (value !== undefined) kept[key] = value
  }
  return kept
}

/**
 * The folder-relative file a request for an asset names, or null when it leaves the folder or is
 * not a valid path (a bad percent escape throws in `decodeURIComponent`).
 */
export function assetFile(root: string, pathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  return contained(root, decoded)
}

/**
 * The address on the configured assets origin a request is fetched from, or null when it would
 * leave that origin. The origin is joined to the path as text: resolving the path against it
 * would let a path such as `//host/x` replace the host.
 */
export function assetTarget(base: string, pathname: string, search: string): string | null {
  let origin: string
  try {
    origin = new URL(base).origin
  } catch {
    return null
  }
  let target: URL
  try {
    target = new URL(`${origin}${pathname}${search}`)
  } catch {
    return null
  }
  return target.origin === origin ? target.href : null
}

/** Whether this container's process limit is too low for Chromium's usual process model. */
function processLimitIsLow(): boolean {
  if (process.platform !== 'linux') return false
  for (const file of ['/sys/fs/cgroup/pids.max', '/sys/fs/cgroup/pids/pids.max']) {
    try {
      const limit = Number.parseInt(readFileSync(file, 'utf8'), 10)
      if (Number.isFinite(limit)) return limit < 300
    } catch {
      // Not this cgroup layout.
    }
  }
  return false
}

/** The folder the page package builds into, beside this package. */
export function defaultPageDir(): string {
  return fileURLToPath(new URL('../../scene-view-page/dist/', import.meta.url))
}

/**
 * The folder holding a Chromium the driver can start, or undefined: the one named, else the one
 * the environment names. It does not search the system; a host that wants a browser names it.
 */
export function chromiumFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.PASCAL_VIEW_CHROMIUM?.trim() || undefined
}

/**
 * Renders scenes in headless Chromium. One browser is kept for the process and started on the
 * first picture, with one page that stays open between pictures (a software renderer spends most
 * of a first picture compiling shaders) and closes when idle or after any failure. Pictures are
 * taken one at a time: a software renderer holds a core and about a gigabyte.
 * The page can reach nothing but its own files and the assets folder: every other request is
 * refused.
 */
export function createChromiumSceneRenderer(
  options: ChromiumSceneRendererOptions = {},
): SceneRenderer & { warm(): boolean } {
  const pageDir = resolve(options.pageDir ?? defaultPageDir())
  const assetsDir = options.assetsDir ? resolve(options.assetsDir) : undefined
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS
  let browser: Promise<Browser> | undefined
  let tail: Promise<unknown> = Promise.resolve()

  async function launch(): Promise<Browser> {
    if (!existsSync(join(pageDir, 'index.html')))
      throw new RenderUnavailableError(
        'view_unavailable',
        `The scene page is not built (no index.html in ${pageDir}): run the build of @spatial-studio/scene-view-page.`,
      )
    try {
      const { chromium } = await import('playwright-core')
      return await chromium.launch({
        env: browserEnv(),
        ...(options.executablePath ? { executablePath: options.executablePath } : {}),
        chromiumSandbox: options.sandbox === true,
        args: [
          '--use-angle=swiftshader',
          '--enable-unsafe-swiftshader',
          '--ignore-gpu-blocklist',
          // A container's /dev/shm is 64 MB.
          '--disable-dev-shm-usage',
          // Chromium's usual processes and threads peak near 170 tasks; one process peaks near 75,
          // inside a container limited to 128.
          ...((options.multiProcess ?? !processLimitIsLow())
            ? []
            : ['--single-process', '--no-zygote', '--in-process-gpu']),
          ...(options.args ?? []),
        ],
      })
    } catch (error) {
      throw new RenderUnavailableError(
        'view_unavailable',
        `Chromium could not start (${firstLine(error)}). Set PASCAL_VIEW_CHROMIUM to a Chromium binary.`,
      )
    }
  }

  async function browserForRender(): Promise<Browser> {
    if (browser) {
      const current = await browser.catch(() => undefined)
      if (current?.isConnected()) return current
      browser = undefined
    }
    browser = launch()
    browser.catch(() => {
      browser = undefined
    })
    return browser
  }

  async function serve(route: Route): Promise<void> {
    // A throw out of a route handler is an unhandled rejection, which ends the server process.
    try {
      const url = new URL(route.request().url())
      if (url.origin === PAGE_ORIGIN) {
        const file = contained(pageDir, url.pathname === '/' ? '/index.html' : url.pathname)
        // The viewer resolves some asset paths against the page itself.
        if (!file || !existsSync(file)) return await serveAsset(route, url)
        return await fulfil(route, file)
      }
      // Draco and Basis decoders, fonts and everything else on the network stay out.
      await route.abort('blockedbyclient')
    } catch {
      await route.abort('failed').catch(() => {})
    }
  }

  async function serveAsset(route: Route, url: URL): Promise<void> {
    const artifact = /^\/artifacts\/([0-9a-f]{64})$/.exec(url.pathname)?.[1]
    if (artifact) {
      const bytes = await options.artifacts?.read(artifact).catch(() => null)
      if (!bytes) return route.fulfill({ status: 404, body: 'not found' })
      return route.fulfill({
        status: 200,
        body: Buffer.from(bytes),
        contentType: 'model/gltf-binary',
      })
    }
    if (assetsDir) {
      const file = assetFile(assetsDir, url.pathname)
      if (file) return fulfil(route, file)
    } else if (options.assetsUrl) {
      const target = assetTarget(options.assetsUrl, url.pathname, url.search)
      if (target) {
        const response = await route.fetch({ url: target, maxRedirects: 0 }).catch(() => null)
        if (response?.ok()) return route.fulfill({ response })
      }
    }
    return route.fulfill({ status: 404, body: 'not found' })
  }

  type Warm = { context: BrowserContext; page: Page; problems: string[] }
  let warm: Warm | undefined
  /** Every context open, a warm-up included, so closing reaches one that is still starting. */
  const open = new Set<BrowserContext>()
  /** Counts the times the page was thrown away: work begun before one must not outlive it. */
  let generation = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  /** Pictures running or waiting. */
  let queued = 0
  /** The last picture's work, settled or not: one the caller left may still be loading a scene. */
  let inflight: Promise<void> = Promise.resolve()

  function armIdle(): void {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (queued === 0) void dropWarm()
    }, idleMs)
    idleTimer.unref?.()
  }

  async function dropWarm(): Promise<void> {
    generation++
    warm = undefined
    if (idleTimer) clearTimeout(idleTimer)
    const closing = [...open]
    open.clear()
    // A context that is still warming up fails its own navigation when it is closed.
    await bounded(Promise.all(closing.map((context) => context.close().catch(() => {}))), CLOSE_MS)
  }

  /** The page that draws, kept between pictures: its shaders are compiled, which costs most of a first picture. */
  async function warmPage(): Promise<Warm> {
    if (warm && !warm.page.isClosed()) return warm
    const began = generation
    const instance = await browserForRender()
    const context = await instance.newContext({
      // The scene builds in a small window: a software renderer's frame costs its pixels.
      viewport: LOADING_VIEWPORT,
      deviceScaleFactor: 1,
      serviceWorkers: 'block',
    })
    open.add(context)
    const problems: string[] = []
    const debug = process.env.PASCAL_VIEW_DEBUG === '1'
    try {
      // Thrown away while the browser or this context was starting: nothing may use it.
      if (began !== generation) throw new Error('The page was closed while it started.')
      const page = await context.newPage()
      page.on('pageerror', (error) => problems.push(error.message))
      page.on('console', (message) => {
        if (message.type() === 'error') problems.push(message.text())
        else if (debug) console.error(message.text())
      })
      await context.route('**/*', serve)
      await page.goto(`${PAGE_ORIGIN}/index.html${debug ? '?debug' : ''}`, { waitUntil: 'load' })
      await page.waitForFunction(
        () => (globalThis as unknown as { pascalRender?: PageApi }).pascalRender?.ready === true,
      )
      if (began !== generation || !open.has(context))
        throw new Error('The page was closed while it started.')
      warm = { context, page, problems }
      return warm
    } catch (error) {
      open.delete(context)
      await bounded(
        context.close().catch(() => {}),
        CLOSE_MS,
      )
      throw error
    }
  }

  const cancelled = () => new RenderUnavailableError('view_failed', 'The view was cancelled.')

  async function renderOnce(request: RenderRequest, signal?: AbortSignal): Promise<RenderResult> {
    if (signal?.aborted) throw cancelled()
    let timer: ReturnType<typeof setTimeout> | undefined
    let problems: string[] = []
    // Where the picture has got to. A caller that leaves before the capture starts costs the page
    // nothing: what is loading finishes, the picture is skipped and the page stays warm. One that
    // leaves during the capture leaves the page mid-frame, which is thrown away.
    let phase: 'preparing' | 'capturing' = 'preparing'
    let leftBy: 'abort' | 'timeout' | undefined
    try {
      const left = new Promise<never>((_, reject) => {
        const stop = () => {
          leftBy ??= 'abort'
          reject(cancelled())
        }
        if (signal?.aborted) stop()
        signal?.addEventListener('abort', stop, { once: true })
        timer = setTimeout(() => {
          leftBy = 'timeout'
          reject(
            new RenderUnavailableError(
              'view_timeout',
              `The picture was not ready in ${Math.round(timeoutMs / 1000)} s: ask for a smaller one (maxPx) or a simpler view.`,
            ),
          )
        }, timeoutMs)
      })
      if (idleTimer) clearTimeout(idleTimer)
      const previous = inflight
      const work = (async () => {
        // The last caller may have left while its scene was still loading: let that finish, or
        // throw the page away if it is stuck, before this picture loads its own.
        if (!(await settledWithin(previous, timeoutMs))) await dropWarm()
        if (leftBy) throw cancelled()
        const current = await warmPage()
        problems = current.problems
        problems.length = 0
        const { page } = current
        await page.setViewportSize(LOADING_VIEWPORT)
        await page.evaluate(
          (scene) => (globalThis as unknown as { pascalRender: PageApi }).pascalRender.load(scene),
          request.scene,
        )
        if (leftBy) throw cancelled()
        phase = 'capturing'
        await page.setViewportSize({ width: request.size.w, height: request.size.h })
        const { scene: _scene, ...view } = request
        const shot = await page.evaluate(
          (input) =>
            (globalThis as unknown as { pascalRender: PageApi }).pascalRender.capture(input),
          view,
        )
        return shot as PageCapture
      })()
      inflight = work.then(
        () => {},
        () => {},
      )
      work.catch(() => {})
      const shot = await Promise.race([work, left])
      return {
        png: new Uint8Array(Buffer.from(shot.png, 'base64')),
        width: shot.width,
        height: shot.height,
        ...(shot.presentation ? { presentation: shot.presentation } : {}),
        ...(shot.sun ? { sun: shot.sun } : {}),
        ...(shot.exposure ? { exposure: shot.exposure } : {}),
      }
    } catch (error) {
      // A page that failed, timed out or was left mid-capture may be mid-frame: the next picture
      // starts afresh. A caller that left earlier keeps the page its picture warmed.
      if (!(leftBy === 'abort' && phase === 'preparing')) await dropWarm()
      if (error instanceof RenderUnavailableError) throw error
      const detail = problems.length ? ` Page errors: ${problems.slice(0, 3).join(' | ')}` : ''
      throw new RenderUnavailableError(
        'view_failed',
        `The picture could not be taken: ${firstLine(error)}.${detail}`,
      )
    } finally {
      if (timer) clearTimeout(timer)
      armIdle()
    }
  }

  const maxQueue = Math.max(0, options.maxQueue ?? DEFAULT_MAX_QUEUE)
  return {
    /** Whether a page is open and ready: the next picture skips its start-up. */
    warm: () => warm !== undefined && !warm.page.isClosed(),
    render(request, signal) {
      if (queued > maxQueue)
        return Promise.reject(
          new RenderUnavailableError(
            'view_busy',
            'Another picture is being drawn and one is already waiting: wait for them, then ask again.',
          ),
        )
      queued++
      const run = tail.then(() => renderOnce(request, signal))
      const settled = run.then(
        () => {},
        () => {},
      )
      tail = settled
      void settled.then(() => {
        queued--
      })
      if (!signal) return run
      // A caller that has given up is answered at once; its place in the queue frees when its turn
      // comes and finds it cancelled.
      return Promise.race([
        run,
        new Promise<never>((_, reject) => {
          const stop = () =>
            reject(new RenderUnavailableError('view_failed', 'The view was cancelled.'))
          if (signal.aborted) stop()
          else signal.addEventListener('abort', stop, { once: true })
        }),
      ])
    },
    async close() {
      await dropWarm()
      const current = browser
      browser = undefined
      await bounded(
        (async () => {
          await (await current?.catch(() => undefined))?.close().catch(() => {})
        })(),
        CLOSE_MS,
      )
    },
  }
}

/** Whether `promise` settles within `ms`, either way. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const finished = await Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms)
      timer.unref?.()
    }),
  ])
  if (timer) clearTimeout(timer)
  return finished
}

/** `promise`, or nothing after `ms`: a close that hangs must not hold the caller. */
async function bounded(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
      timer.unref?.()
    }),
  ])
  if (timer) clearTimeout(timer)
}

/** `path` under `root`, or null when it leaves it. */
function contained(root: string, path: string): string | null {
  const file = normalize(join(root, path))
  return file === root || file.startsWith(root + sep) ? file : null
}

async function fulfil(route: Route, file: string | null): Promise<void> {
  if (!file) return route.fulfill({ status: 403, body: 'forbidden' })
  try {
    const body = await readFile(file)
    return route.fulfill({
      status: 200,
      body,
      contentType: TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
    })
  } catch {
    return route.fulfill({ status: 404, body: 'not found' })
  }
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return (text.split('\n')[0] ?? text).slice(0, 300)
}
