// Fixture for secret-in-log.yml: `opengrep test scripts/triage/opengrep` checks each annotation.
export function fixture(request: Request, config: { apiKey: string }, token: string) {
  // ruleid: credential-in-log
  console.log('scene token', process.env.PASCAL_SCENE_API_TOKEN)
  // ruleid: credential-in-log
  console.error(`auth header: ${request.headers.get('authorization')}`)
  // ruleid: credential-in-log
  console.warn('key', config.apiKey)
  // ok: credential-in-log
  console.log('token configured:', Boolean(process.env.PASCAL_SCENE_API_TOKEN))
  // ok: credential-in-log
  console.log('token length', token.length)
  // ok: credential-in-log
  console.log('parsed token', token)
  // ok: credential-in-log
  console.log('port', process.env.PORT)
}
