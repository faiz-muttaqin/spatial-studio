/**
 * Where an agent sends a file's bytes. The MCP server only declares imports; each file goes to the
 * editor's upload route (`PUT /api/imports/uploads/<upload>`), so the tools need the editor's
 * address:
 * 1. `PASCAL_PUBLIC_URL`, the editor's own setting, when the host sets it for this server;
 * 2. `PASCAL_EDITOR_ORIGIN`, the editor's address the CLI gives its MCP service (scene links use
 *    it too);
 * 3. otherwise the MCP request's `Host`, when it is a bare site name: the documented deployment
 *    serves `/mcp` from the editor's own server block (docs/spatial-studio/DEPLOYMENT.md, "Remote
 *    MCP through Nginx"), whose `Host $host` never carries a port;
 * 4. otherwise nothing, and the agent prefixes the path with the editor's address.
 * A host with a port is this server's own listener reached directly (a tailnet name, a Docker host
 * alias), as is a loopback name, a bare IP or a one-label name: never the editor's.
 */

const UPLOAD_ROUTE = '/api/imports/uploads/'
/** The shell variable a command uses when this server does not know the editor's address. */
export const EDITOR_URL_VARIABLE = 'EDITOR_URL'

/** The editor's address without a trailing slash, or null when this server cannot know it. */
export function editorAddress(
  env: Readonly<Record<string, string | undefined>>,
  request?: Request,
): string | null {
  // A value the operator set but that is not an address is not replaced by a guess.
  const configured = env.PASCAL_PUBLIC_URL?.trim() || env.PASCAL_EDITOR_ORIGIN?.trim()
  if (configured) return configuredAddress(configured)
  const host = request?.headers.get('host')
  if (!host) return null
  let url: URL
  try {
    url = new URL(`http://${host}`)
  } catch {
    return null
  }
  if (url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    return null
  if (!isSiteName(url.hostname)) return null
  // Always HTTPS: TLS ends at the proxy, and a forwarded scheme a caller can set must not turn a
  // capability's address into cleartext.
  return `https://${url.hostname}`
}

function configuredAddress(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password)
    return null
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

function isSiteName(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, '')
  if (!/^[a-z0-9.-]+$/.test(name) || /^\d+(\.\d+){3}$/.test(name)) return false
  if (name === 'localhost' || name.endsWith('.localhost')) return false
  return name.includes('.')
}

/** The upload's path on the editor, absolute when the editor's address is known. */
export function uploadUrl(address: string | null, uploadId: string): string {
  return `${address ?? ''}${UPLOAD_ROUTE}${uploadId}`
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * A `curl` (7.76 or later, for `--fail-with-body`) that sends one file, run from the folder the
 * declared paths are relative to:
 * - `-g` keeps the `[ ]` and `{ }` a path may hold from being read as curl's globs;
 * - the path starts with `./` so a name like `-` is never read as standard input;
 * - `--fail-with-body` exits non-zero on a refusal and still prints its JSON;
 * - `-L --max-redirs 0` makes a redirect an error: without it curl reports success for a 3xx that
 *   uploaded nothing.
 */
export function uploadCommand(
  address: string | null,
  upload: { uploadId: string; path: string; token: string },
): string {
  const target =
    address === null
      ? `"\${${EDITOR_URL_VARIABLE}%/}"${shellQuote(`${UPLOAD_ROUTE}${upload.uploadId}`)}`
      : shellQuote(uploadUrl(address, upload.uploadId))
  return [
    'curl -sS -g --fail-with-body -L --max-redirs 0',
    `--upload-file ${shellQuote(`./${upload.path}`)}`,
    `-H ${shellQuote(`Authorization: Bearer ${upload.token}`)}`,
    target,
  ].join(' ')
}
