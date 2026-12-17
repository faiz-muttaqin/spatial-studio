import { describe, expect, test } from 'bun:test'
import { editorAddress, uploadCommand, uploadUrl } from './import-upload-url'

const request = (headers: Record<string, string>) =>
  new Request('http://127.0.0.1:4311/mcp', { method: 'POST', headers })

describe('the editor address an upload goes to', () => {
  test('PASCAL_PUBLIC_URL wins, without its trailing slash', () => {
    const configured = { PASCAL_PUBLIC_URL: ' https://studio.example.com/ ' }
    expect(editorAddress(configured)).toEqual({
      base: 'https://studio.example.com',
      source: 'configured',
    })
    expect(editorAddress(configured, request({ host: 'other.example.org' }))).toEqual({
      base: 'https://studio.example.com',
      source: 'configured',
    })
    expect(editorAddress({ PASCAL_PUBLIC_URL: 'http://localhost:3000' })).toEqual({
      base: 'http://localhost:3000',
      source: 'configured',
    })
  })

  test('a configured value that is not an address is not replaced by a guess', () => {
    for (const value of ['studio.example.com', 'ftp://studio.example.com', 'https://a:b@x.io'])
      expect(
        editorAddress({ PASCAL_PUBLIC_URL: value }, request({ host: 'studio.example.com' })),
      ).toEqual({ base: null, source: 'unknown' })
  })

  test("a request's host is used only when it names a site", () => {
    expect(editorAddress({}, request({ host: 'studio.example.com' }))).toEqual({
      base: 'https://studio.example.com',
      source: 'request',
    })
    expect(editorAddress({}, request({ host: 'studio.example.com:8443' })).base).toBe(
      'https://studio.example.com:8443',
    )
    expect(
      editorAddress({}, request({ host: 'studio.lan.example', 'x-forwarded-proto': 'http' })).base,
    ).toBe('http://studio.lan.example')
    // This server's own address: a direct connection, an SSH tunnel, a container name.
    for (const host of [
      'localhost:4311',
      '127.0.0.1:4311',
      '[::1]:4311',
      'studio.localhost',
      '203.0.113.7',
      'mcp:3000',
    ])
      expect(editorAddress({}, request({ host }))).toEqual({ base: null, source: 'unknown' })
    expect(editorAddress({})).toEqual({ base: null, source: 'unknown' })
  })
})

describe('the upload command', () => {
  const upload = { uploadId: 'abcdefghijklmnop', path: "models/it's a-house.ifc", token: 'T0k-en_' }

  /** Runs the command with `curl` replaced by a function that prints each argument it gets. */
  const argumentsOf = (command: string, env: Record<string, string> = {}) =>
    Bun.spawnSync(['/bin/sh', '-c', `curl() { printf '%s\\n' "$@"; }; ${command}`], { env })
      .stdout.toString()
      .trimEnd()
      .split('\n')

  test('reaches the shell as the intended arguments, the path never read as an option', () => {
    const address = { base: 'https://studio.example.com', source: 'configured' } as const
    expect(uploadUrl(address, upload.uploadId)).toBe(
      'https://studio.example.com/api/imports/uploads/abcdefghijklmnop',
    )
    expect(argumentsOf(uploadCommand(address, upload))).toEqual([
      '-sS',
      '--upload-file',
      "./models/it's a-house.ifc",
      '-H',
      'Authorization: Bearer T0k-en_',
      'https://studio.example.com/api/imports/uploads/abcdefghijklmnop',
    ])
  })

  test('takes the editor address from EDITOR_URL when this server does not know it', () => {
    const address = { base: null, source: 'unknown' } as const
    expect(uploadUrl(address, upload.uploadId)).toBe('/api/imports/uploads/abcdefghijklmnop')
    expect(
      argumentsOf(uploadCommand(address, upload), { EDITOR_URL: 'https://x.example' }).at(-1),
    ).toBe('https://x.example/api/imports/uploads/abcdefghijklmnop')
  })
})
