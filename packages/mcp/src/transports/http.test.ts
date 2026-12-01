import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Client, SdkErrorCode, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { McpServer } from '@modelcontextprotocol/server'
import { SceneBridge } from '../bridge/scene-bridge'
import { createSessionBridge } from '../bridge/session-scene'
import { createPascalMcpServer } from '../server'
import { connectHttp, type HttpTransportHandle } from './http'

let bridge: SceneBridge
let server: McpServer
let handle: HttpTransportHandle | null = null

beforeEach(() => {
  bridge = new SceneBridge()
  bridge.loadDefault()
  server = createPascalMcpServer({ bridge })
})

afterEach(async () => {
  if (handle) {
    await handle.close()
    handle = null
  }
})

test('connectHttp listens on the given port and accepts MCP traffic', async () => {
  // Port 0 → OS assigns an ephemeral port.
  handle = await connectHttp(() => server, 0)
  expect(handle.port).toBeGreaterThan(0)

  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const clientTransport = new StreamableHTTPClientTransport(url)
  const client = new Client({ name: 'http-test-client', version: '0.0.0' })

  try {
    await client.connect(clientTransport)
    const tools = await client.listTools()
    expect(Array.isArray(tools.tools)).toBe(true)
  } finally {
    await client.close()
  }
})

test('connectHttp serves a negotiating client the 2025 sessionful protocol', async () => {
  handle = await connectHttp(() => server, 0)
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const client = new Client(
    { name: 'http-test-client', version: '0.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  )

  try {
    await client.connect(new StreamableHTTPClientTransport(url))
    expect(client.getProtocolEra()).toBe('legacy')
    expect(client.getNegotiatedProtocolVersion()?.startsWith('2025-')).toBe(true)
    const tools = await client.listTools()
    expect(tools.tools.some((tool) => tool.name === 'get_scene')).toBe(true)
  } finally {
    await client.close()
  }
})

test('connectHttp refuses a client pinned to 2026-07-28', async () => {
  handle = await connectHttp(() => server, 0)
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const client = new Client(
    { name: 'http-test-client', version: '0.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  )

  try {
    await expect(client.connect(new StreamableHTTPClientTransport(url))).rejects.toMatchObject({
      code: SdkErrorCode.EraNegotiationFailed,
    })
  } finally {
    await client.close()
  }
})

test('connectHttp close() stops the server', async () => {
  handle = await connectHttp(() => server, 0)
  const port = handle.port
  await handle.close()
  handle = null

  // A fresh fetch to the old port should fail (connection refused).
  let didConnect = false
  try {
    await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(500),
    })
    didConnect = true
  } catch {
    didConnect = false
  }
  expect(didConnect).toBe(false)
})

test('connectHttp requires auth when binding a non-loopback host', async () => {
  await expect(connectHttp(() => server, 0, { host: '0.0.0.0' })).rejects.toThrow(
    /requires PASCAL_MCP_HTTP_TOKEN/,
  )
})

test('connectHttp rejects unauthenticated requests when a token is configured', async () => {
  handle = await connectHttp(() => server, 0, { authToken: 'secret' })

  const response = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })

  expect(response.status).toBe(401)
})

test('connectHttp handles allowed CORS preflight', async () => {
  handle = await connectHttp(() => server, 0, {
    authToken: 'secret',
    allowedOrigins: ['https://app.example'],
  })

  const response = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example',
      'access-control-request-method': 'POST',
    },
  })

  expect(response.status).toBe(204)
  expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example')
})

test('connectHttp serves authenticated supervisor health', async () => {
  handle = await connectHttp(() => server, 0, {
    authToken: 'secret',
    health: { version: '1.2.3', instanceId: 'instance-1' },
  })

  const response = await fetch(`http://127.0.0.1:${handle.port}/health`, {
    headers: { authorization: 'Bearer secret' },
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    status: 'ok',
    app: 'mcp',
    version: '1.2.3',
    instanceId: 'instance-1',
  })
})

test('connectHttp returns a full tool result in a session and refuses it after DELETE', async () => {
  handle = await connectHttp(() => server, 0)
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const transport = new StreamableHTTPClientTransport(url)
  const client = new Client({ name: 'http-session-client', version: '0.0.0' })

  try {
    await client.connect(transport)
    const sessionId = transport.sessionId
    expect(sessionId).toBeString()

    const scene = await client.callTool({ name: 'get_scene', arguments: {} })
    expect(scene.isError).toBeFalsy()
    expect(JSON.stringify(scene.content).length).toBeGreaterThan(200)

    await transport.terminateSession()
    const stale = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(stale.status).toBe(404)
    expect(await stale.json()).toEqual({ error: 'session_not_found' })
  } finally {
    await client.close()
  }
})

function wallCount(result: Awaited<ReturnType<Client['callTool']>>): number {
  const text = (result.content as Array<{ type: string; text?: string }>).find(
    (part) => part.type === 'text',
  )?.text
  const parsed = JSON.parse(text ?? '{}') as { walls?: unknown[] }
  return parsed.walls?.length ?? 0
}

test('connectHttp isolates simultaneous client sessions', async () => {
  const live = new SceneBridge()
  live.loadDefault()
  const liveBefore = JSON.stringify(live.exportJSON())
  handle = await connectHttp(() => createPascalMcpServer({ bridge: createSessionBridge() }), 0)
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const first = new Client({ name: 'first-client', version: '0.0.0' })
  const second = new Client({ name: 'second-client', version: '0.0.0' })

  try {
    await Promise.all([
      first.connect(new StreamableHTTPClientTransport(url)),
      second.connect(new StreamableHTTPClientTransport(url)),
    ])
    const added = await first.callTool({
      name: 'add_wall',
      arguments: { start: [0, 0], end: [4, 0] },
    })
    expect(added.isError).toBeFalsy()
    expect(wallCount(await first.callTool({ name: 'get_walls', arguments: {} }))).toBe(1)
    // The second session holds its own scene: the first session's wall is not in it,
    // and nothing either session did reached the process's shared editor store.
    expect(wallCount(await second.callTool({ name: 'get_walls', arguments: {} }))).toBe(0)
    expect(JSON.stringify(live.exportJSON())).toBe(liveBefore)
  } finally {
    await Promise.all([first.close(), second.close()])
  }
})

test('connectHttp keeps a connected session past the idle time', async () => {
  handle = await connectHttp(() => createPascalMcpServer({ bridge: createSessionBridge() }), 0, {
    sessionIdleMs: 100,
  })
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const client = new Client({ name: 'connected-client', version: '0.0.0' })

  try {
    // The client keeps its standing GET stream open: a request in progress, so the session is
    // connected, not idle, however long it waits between calls.
    await client.connect(new StreamableHTTPClientTransport(url))
    await new Promise((resolve) => setTimeout(resolve, 400))
    const tools = await client.listTools()
    expect(tools.tools.length).toBeGreaterThan(0)
  } finally {
    await client.close().catch(() => {})
  }
})

test('connectHttp closes a session left idle, and its id then answers 404', async () => {
  handle = await connectHttp(() => createPascalMcpServer({ bridge: createSessionBridge() }), 0, {
    sessionIdleMs: 100,
  })
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const post = (body: unknown, sessionId?: string) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify(body),
    })

  // A scripted client: plain requests, no standing stream, and no DELETE when it is done.
  const init = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'scripted-client', version: '0.0.0' },
    },
  })
  const sessionId = init.headers.get('mcp-session-id')
  expect(sessionId).toBeString()
  await init.text()
  const listed = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, sessionId!)
  expect(listed.status).toBe(200)
  await listed.text()

  await new Promise((resolve) => setTimeout(resolve, 400))
  const stale = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, sessionId!)
  expect(stale.status).toBe(404)
  expect(await stale.json()).toEqual({ error: 'session_not_found' })
})
