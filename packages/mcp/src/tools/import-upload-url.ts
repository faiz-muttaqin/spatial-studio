/**
 * Where an agent sends a file's bytes. The MCP server only declares imports; each file goes to the
 * editor's upload route over HTTPS (`PUT /api/imports/uploads/<upload>`), so the tools need the
 * editor's address:
 * 1. `PASCAL_PUBLIC_URL`, the editor's own setting, when the host sets it for this server;
 * 2. otherwise the MCP request's `Host`, when it names a site: a public name reaches this server
 *    only through the reverse proxy, and the documented deployment serves `/mcp` from the editor's
 *    own server block (docs/spatial-studio/DEPLOYMENT.md, "Remote MCP through Nginx");
 * 3. otherwise nothing, and the agent prefixes the path with the editor's address.
 * A loopback name, a bare IP or a one-label name is this server's own address (a direct connection,
 * an SSH tunnel, a container name), never the editor's.
 */

export const UPLOAD_ROUTE = '/api/imports/uploads/'
/** The shell variable a command uses when this server does not know the editor's address. */
export const EDITOR_URL_VARIABLE = 'EDITOR_URL'

export type EditorAddress =
  | { base: string; source: 'configured' | 'request' }
  | { base: null; source: 'unknown' }

const UNKNOWN: EditorAddress = { base: null, source: 'unknown' }

export function editorAddress(
  env: Readonly<Record<string, string | undefined>>,
  request?: Request,
): EditorAddress {
  const configured = env.PASCAL_PUBLIC_URL?.trim()
  // A value the operator set but that is not an address is not replaced by a guess.
  if (configured) return configuredAddress(configured) ?? UNKNOWN
  const host = request?.headers.get('host')
  if (!host) return UNKNOWN
  let url: URL
  try {
    url = new URL(`http://${host}`)
  } catch {
    return UNKNOWN
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return UNKNOWN
  if (!isSiteName(url.hostname)) return UNKNOWN
  // TLS ends at the proxy, which may not say so; a site serving a bearer-authenticated MCP is HTTPS.
  const forwarded = request?.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  const scheme = forwarded === 'http' || forwarded === 'https' ? forwarded : 'https'
  return { base: `${scheme}://${url.host}`, source: 'request' }
}

function configuredAddress(value: string): EditorAddress | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password)
    return null
  return { base: `${url.origin}${url.pathname.replace(/\/+$/, '')}`, source: 'configured' }
}

function isSiteName(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, '')
  if (name.startsWith('[') || /^\d+(\.\d+){3}$/.test(name)) return false
  if (name === 'localhost' || name.endsWith('.localhost')) return false
  return name.includes('.')
}

/** The upload's path on the editor, and its absolute URL when the editor's address is known. */
export function uploadUrl(address: EditorAddress, uploadId: string): string {
  return `${address.base ?? ''}${UPLOAD_ROUTE}${uploadId}`
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * A `curl` that sends one file, run from the folder the declared paths are relative to. The path
 * starts with `./` so a name like `-` is never read as standard input.
 */
export function uploadCommand(
  address: EditorAddress,
  upload: { uploadId: string; path: string; token: string },
): string {
  const target =
    address.base === null
      ? `"$${EDITOR_URL_VARIABLE}"${shellQuote(`${UPLOAD_ROUTE}${upload.uploadId}`)}`
      : shellQuote(uploadUrl(address, upload.uploadId))
  return [
    'curl -sS',
    `--upload-file ${shellQuote(`./${upload.path}`)}`,
    `-H ${shellQuote(`Authorization: Bearer ${upload.token}`)}`,
    target,
  ].join(' ')
}
