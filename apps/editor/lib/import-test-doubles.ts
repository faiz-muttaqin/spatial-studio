/**
 * Test doubles for the import screen's network: a scripted `XMLHttpRequest` and a routed `fetch`.
 * Test-only; nothing in the app imports this module.
 */

type Listener = (event: { loaded: number; total: number; lengthComputable: boolean }) => void

/** An upload request the test drives by hand: report progress, then answer, fail or abort. */
export class FakeUploadRequest {
  static made: FakeUploadRequest[] = []
  method = ''
  url = ''
  headers: Record<string, string> = {}
  body: Blob | null = null
  status = 0
  responseText = ''
  responseType = ''
  aborted = false
  private responseHeaders: Record<string, string> = {}
  upload: { onprogress: Listener | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  sent: Promise<void>
  private markSent!: () => void

  constructor() {
    FakeUploadRequest.made.push(this)
    this.sent = new Promise((resolve) => {
      this.markSent = resolve
    })
  }

  open(method: string, url: string) {
    this.method = method
    this.url = url
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value
  }
  getResponseHeader(name: string) {
    return this.responseHeaders[name.toLowerCase()] ?? null
  }
  send(body: Blob) {
    this.body = body
    this.markSent()
  }
  abort() {
    this.aborted = true
    this.onabort?.()
  }

  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ loaded, total, lengthComputable: true })
  }
  respond(status: number, body: unknown, headers: Record<string, string> = {}) {
    this.status = status
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body)
    this.responseHeaders = Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    )
    this.onload?.()
  }
  fail() {
    this.onerror?.()
  }
}

export const asRequest = (request: FakeUploadRequest) => request as unknown as XMLHttpRequest

export type Route = (request: Request) => Response | undefined | Promise<Response | undefined>

/** Replaces `fetch` with routes tried in order; returns the calls and a restore. */
export function routeFetch(routes: Route[]) {
  const calls: Request[] = []
  const previous = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(new URL(String(input), 'http://127.0.0.1'), init)
    calls.push(request)
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    for (const route of routes) {
      const response = await route(request.clone())
      if (response) return response
    }
    return Response.json({ error: 'not_found' }, { status: 404 })
  }) as typeof fetch
  return { calls, restore: () => (globalThis.fetch = previous) }
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers })
