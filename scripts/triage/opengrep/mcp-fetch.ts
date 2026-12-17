// Fixture for mcp-fetch.yml: `opengrep test scripts/triage/opengrep` checks each annotation.
export async function download(url: string, id: string) {
  // ruleid: mcp-fetch-without-safe-fetch
  const response = await fetch(url)
  // ruleid: mcp-fetch-without-safe-fetch
  const built = await fetch(`${url}/index.json`)
  // ok: mcp-fetch-without-safe-fetch
  const fixed = await fetch('https://registry.example/index.json')
  // ok: mcp-fetch-without-safe-fetch
  const pinned = await fetch(`https://registry.example/items/${encodeURIComponent(id)}`)
  return [response.status, built.status, fixed.status, pinned.status]
}
