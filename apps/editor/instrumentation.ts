/**
 * Runs once when the Next server starts, before it takes requests. In the Node runtime it starts
 * the model import worker (`lib/import-worker.ts`) without waiting for it; Next skips this hook
 * during `next build`.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startImportWorker } = await import('./lib/import-worker')
    startImportWorker()
  }
}
