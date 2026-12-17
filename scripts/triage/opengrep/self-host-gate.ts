// Fixture for self-host-gate.yml: `opengrep test scripts/triage/opengrep` checks each annotation.
declare function guardSceneApiRequest(request: Request, opts?: object): Response | null
declare function validatePublicReadRateLimit(request: Request): Response | null

function unguarded(request: Request) {
  return Response.json({ deleted: request.url })
}

async function guarded(request: Request) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  return Response.json({ ok: true })
}

// ruleid: self-guarded-route-without-guard
export async function DELETE(request: Request) {
  return unguarded(request)
}

// ok: self-guarded-route-without-guard
export async function HEAD(request: Request) {
  return guarded(request)
}

// ok: self-guarded-route-without-guard
export async function PUT(request: Request) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  return Response.json({ ok: true })
}

// ok: self-guarded-route-without-guard
export function PATCH(request: Request) {
  if (guardSceneApiRequest(request)) return new Response(null, { status: 401 })
  return Response.json({ ok: true })
}

// ok: self-guarded-route-without-guard
export async function GET(request: Request) {
  const limited = validatePublicReadRateLimit(request)
  if (limited) return limited
  return Response.json({ public: true })
}

// ok: self-guarded-route-without-guard
export function OPTIONS() {
  return new Response(null, { status: 204 })
}

// ruleid: self-guarded-route-without-guard
export const POST = async (request: Request) => Response.json({ echo: await request.text() })

export function uploadGuard(request: Request) {
  // ruleid: scene-api-guard-skips-auth
  const open = guardSceneApiRequest(request, { skipAuth: true, skipRateLimit: true })
  // ok: scene-api-guard-skips-auth
  const limited = guardSceneApiRequest(request, { skipRateLimit: true })
  return open ?? limited
}

// ruleid: self-host-gate-exemption
const OPEN_PATHS = new Set(['/login', '/api/health'])
// ruleid: self-host-gate-exemption
const SELF_GUARDED_API_PREFIXES = ['/api/scenes']

export const config = {
  // ruleid: self-host-gate-exemption
  matcher: ['/((?!_next/).*)'],
}

export const exempt = (pathname: string) =>
  OPEN_PATHS.has(pathname) || SELF_GUARDED_API_PREFIXES.includes(pathname)
