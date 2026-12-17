import { describe, expect, test } from 'bun:test'
import { editorAddress, uploadCommand, uploadUrl } from './import-upload-url'

const request = (headers: Record<string, string>) =>
  new Request('http://127.0.0.1:4311/mcp', { method: 'POST', headers })

describe('the editor address an upload goes to', () => {
  test('PASCAL_PUBLIC_URL wins, then PASCAL_EDITOR_ORIGIN, without a trailing slash', () => {
    const configured = { PASCAL_PUBLIC_URL: ' https://studio.example.com/ ' }
    expect(editorAddress(configured)).toBe('https://studio.example.com')
    expect(editorAddress(configured, request({ host: 'other.example.org' }))).toBe(
      'https://studio.example.com',
    )
    expect(editorAddress({ ...configured, PASCAL_EDITOR_ORIGIN: 'http://127.0.0.1:3002' })).toBe(
      'https://studio.example.com',
    )
    // The packed CLI starts its MCP service with the editor's address in PASCAL_EDITOR_ORIGIN.
    expect(
      editorAddress(
        { PASCAL_EDITOR_ORIGIN: 'http://127.0.0.1:3002' },
        request({ host: '127.0.0.1:3003' }),
      ),
    ).toBe('http://127.0.0.1:3002')
  })

  test('a configured value that is not an address is not replaced by a guess', () => {
    for (const value of ['studio.example.com', 'ftp://studio.example.com', 'https://a:b@x.io']) {
      expect(
        editorAddress({ PASCAL_PUBLIC_URL: value }, request({ host: 'studio.example.com' })),
      ).toBeNull()
      expect(
        editorAddress({ PASCAL_EDITOR_ORIGIN: value }, request({ host: 'studio.example.com' })),
      ).toBeNull()
    }
  })

  test("a request's host is used only when it names a site", () => {
    expect(editorAddress({}, request({ host: 'studio.example.com' }))).toBe(
      'https://studio.example.com',
    )
    // A forwarded scheme a caller can set never makes the address cleartext.
    expect(
      editorAddress({}, request({ host: 'studio.lan.example', 'x-forwarded-proto': 'http' })),
    ).toBe('https://studio.lan.example')
    // This server's own address (a direct connection, an SSH tunnel, a container name), or a
    // name no site has.
    for (const host of [
      // A port: this server's own listener reached directly (Nginx's `$host` carries none).
      'studio.example.com:8443',
      'box.tailnet.ts.net:3917',
      'host.docker.internal:3000',
      'foo.local:3917',
      'localhost:4311',
      '127.0.0.1:4311',
      '[::1]:4311',
      'studio.localhost',
      '203.0.113.7',
      'mcp:3000',
      'a{b,c}.example.com',
      'studio_1.example.com',
    ])
      expect(editorAddress({}, request({ host }))).toBeNull()
    expect(editorAddress({})).toBeNull()
  })
})

describe('the upload command', () => {
  const upload = {
    uploadId: 'abcdefghijklmnop',
    path: "models/it's [1] {a,b}.ifc",
    token: 'T0k-en_',
  }

  /** Runs the command with `curl` replaced by a function that prints each argument it gets. */
  const argumentsOf = (command: string, env: Record<string, string> = {}) =>
    Bun.spawnSync(['/bin/sh', '-c', `curl() { printf '%s\\n' "$@"; }; ${command}`], { env })
      .stdout.toString()
      .trimEnd()
      .split('\n')

  test('reaches the shell as the intended arguments, the path never read as an option or a glob', () => {
    const address = 'https://studio.example.com'
    expect(uploadUrl(address, upload.uploadId)).toBe(
      'https://studio.example.com/api/imports/uploads/abcdefghijklmnop',
    )
    expect(argumentsOf(uploadCommand(address, upload))).toEqual([
      '-sS',
      '-g',
      '--fail-with-body',
      '-L',
      '--max-redirs',
      '0',
      '--upload-file',
      "./models/it's [1] {a,b}.ifc",
      '-H',
      'Authorization: Bearer T0k-en_',
      'https://studio.example.com/api/imports/uploads/abcdefghijklmnop',
    ])
  })

  test('takes the editor address from EDITOR_URL when this server does not know it', () => {
    expect(uploadUrl(null, upload.uploadId)).toBe('/api/imports/uploads/abcdefghijklmnop')
    for (const EDITOR_URL of ['https://x.example', 'https://x.example/'])
      expect(argumentsOf(uploadCommand(null, upload), { EDITOR_URL }).at(-1)).toBe(
        'https://x.example/api/imports/uploads/abcdefghijklmnop',
      )
  })
})
