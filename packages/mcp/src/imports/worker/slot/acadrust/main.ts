/**
 * The image's entry for the acadrust route (`../routes.json`): one attempt, then exit. The image
 * bundles this file into `/opt/import-worker/acadrust/adapter.mjs`.
 */
import { fileURLToPath } from 'node:url'
import { runAdapter } from './adapter'

try {
  const status = await runAdapter(process.env, fileURLToPath(import.meta.url))
  process.stdout.write(`${JSON.stringify({ adapter: 'done', status })}\n`)
} catch (error) {
  process.stderr.write(`acadrust adapter: ${(error as Error).message}\n`)
  process.exit(1)
}
