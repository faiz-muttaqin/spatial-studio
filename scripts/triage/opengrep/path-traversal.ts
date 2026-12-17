// Fixture for path-traversal.yml: `opengrep test scripts/triage/opengrep` checks each annotation.
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

declare const STORAGE: string
declare const server: {
  registerTool(name: string, config: object, run: (input: { path: string }) => unknown): void
}
declare function isSafeSegment(value: string): boolean

type RouteParams = { params: Promise<{ name: string }> }

export async function GET(request: Request, { params }: RouteParams) {
  const { name } = await params
  // ruleid: request-input-to-filesystem-path
  const bytes = await readFile(join(STORAGE, name))
  const file = new URL(request.url).searchParams.get('file') ?? ''
  // ok: request-input-to-filesystem-path
  const safe = createReadStream(join(STORAGE, basename(file)))
  return new Response(bytes, { headers: { 'x-stream': String(Boolean(safe)) } })
}

export async function PUT(request: Request, { params }: RouteParams) {
  const { name } = await params
  if (!/^[a-z0-9-]{1,64}$/.test(name)) return new Response(null, { status: 404 })
  // ok: request-input-to-filesystem-path
  await Bun.write(join(STORAGE, name), await request.arrayBuffer())
  return new Response(null, { status: 204 })
}

server.registerTool('read_asset', {}, async (input) => {
  // ruleid: request-input-to-filesystem-path
  return readFile(join(STORAGE, input.path))
})

server.registerTool('read_checked_asset', {}, async (input) => {
  if (!isSafeSegment(input.path)) return null
  // ok: request-input-to-filesystem-path
  return readFile(join(STORAGE, input.path))
})
