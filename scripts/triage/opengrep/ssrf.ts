// Fixture for ssrf.yml: `opengrep test scripts/triage/opengrep` checks each annotation.
declare const server: {
  registerTool(name: string, config: object, run: (input: { url: string }) => unknown): void
}

export async function POST(request: Request) {
  const body = await request.json()
  // ruleid: request-input-to-outgoing-request
  const upstream = await fetch(new URL(body.path, 'https://assets.example'))
  // ok: request-input-to-outgoing-request
  const fixed = await fetch(`https://assets.example/items/${encodeURIComponent(body.id)}`)
  return new Response(JSON.stringify([upstream.status, fixed.status]))
}

export async function GET(request: Request) {
  const target = request.headers.get('x-forward-to') ?? ''
  // ruleid: request-input-to-outgoing-request
  return fetch(target)
}

server.registerTool('fetch_asset', {}, async (input) => {
  // ruleid: request-input-to-outgoing-request
  return fetch(input.url)
})
