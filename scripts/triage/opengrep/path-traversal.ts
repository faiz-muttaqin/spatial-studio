// Fixture for path-traversal.yml: `opengrep test scripts/triage/opengrep` checks each annotation.
import { createReadStream } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'

declare const STORAGE: string
declare const server: {
  registerTool(name: string, config: object, run: (input: { path: string }) => unknown): void
}
declare function isSafeSegment(value: string): boolean
declare function isPathInside(parentDir: string, target: string): boolean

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

export async function DELETE(_request: Request, { params }: RouteParams) {
  const { name } = await params
  const target = join(STORAGE, name)
  if (!isPathInside(STORAGE, target)) return new Response(null, { status: 404 })
  // ok: request-input-to-filesystem-path
  await rm(target)
  return new Response(null, { status: 204 })
}

export async function PATCH(_request: Request, { params }: RouteParams) {
  const { name } = await params
  const target = resolve(STORAGE, name)
  if (!target.startsWith(STORAGE + sep)) return new Response(null, { status: 404 })
  // ok: request-input-to-filesystem-path
  return new Response(await readFile(target))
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
