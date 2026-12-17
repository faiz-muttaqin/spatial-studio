import type { ImportQueue } from '@pascal-app/mcp/imports/queue'
import type { WorkspaceItems } from '@pascal-app/mcp/storage'

export type ImportReviewHost = { queue: ImportQueue; library: WorkspaceItems }

const HOST = Symbol.for('spatial-studio.import-review')
type Holder = { [HOST]?: Promise<ImportReviewHost> }

/**
 * The import queue's database and the workspace library, for the review view and publication:
 * one per process, kept on `globalThis` like the upload store. It runs no worker and no
 * housekeeping (the worker does both). A failed open is not cached.
 */
export function getImportReview(): Promise<ImportReviewHost> {
  const holder = globalThis as Holder
  let opening = holder[HOST]
  if (!opening) {
    opening = Promise.all([
      import('@pascal-app/mcp/imports/queue'),
      import('@pascal-app/mcp/storage'),
    ]).then(async ([{ ImportQueue }, { resolveDefaultDatabasePath, WorkspaceItems }]) => {
      const databasePath = resolveDefaultDatabasePath(process.env)
      return {
        queue: await ImportQueue.open({ databasePath }),
        library: new WorkspaceItems(databasePath),
      }
    })
    holder[HOST] = opening
    const attempt = opening
    attempt.catch(() => {
      if (holder[HOST] === attempt) delete holder[HOST]
    })
  }
  return opening
}

/** Test-only: route tests inject a queue and library built from source on their own database. */
export function __setImportReviewForTests(host: ImportReviewHost | null): void {
  const holder = globalThis as Holder
  if (host) holder[HOST] = Promise.resolve(host)
  else delete holder[HOST]
}
