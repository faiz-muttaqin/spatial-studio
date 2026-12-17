import { ImportQueue } from '../imports/queue'
import {
  type ImportPrincipal,
  ImportUploadStore,
  type ImportUploadStoreOptions,
} from '../imports/upload'
import { resolveDefaultDatabasePath } from '../storage'
import type { WorkspaceItems } from '../storage/workspace-items'

/**
 * Who declares jobs through this server, recorded on each job as the editor records its own
 * callers: a caller holding the HTTP bearer token is a token client, as with the Scene API token;
 * over stdio, or on a loopback server without a token, it is the local operator, recorded as admin.
 * `authToken` is the one the HTTP transport checks (`--auth-token`, else `PASCAL_MCP_HTTP_TOKEN`).
 */
export function mcpImportPrincipal(transport: {
  http: boolean
  authToken: string | undefined
}): ImportPrincipal {
  return transport.http && transport.authToken ? 'scene-token' : 'admin'
}

/**
 * Opens the import upload store on first use and keeps it for the process; a failed open is not
 * kept, so the next call tries again. A host that serves the import tools passes this as
 * `ImportToolsHost.store`.
 *
 * File bodies arrive at the editor, whose store sweeps every minute; a server that only declares,
 * reads and cancels jobs needs no sweep of its own, so pass `sweepIntervalMs: 0` there. The store
 * still finishes what a crash left once, when it opens, so the first call of any import tool,
 * `get_import_job` included, can write.
 */
export function importStoreOpener(
  options: ImportUploadStoreOptions,
): () => Promise<ImportUploadStore> {
  let opening: Promise<ImportUploadStore> | null = null
  return () => {
    if (!opening) {
      const attempt = ImportUploadStore.open(options)
      opening = attempt
      attempt.catch(() => {
        if (opening === attempt) opening = null
      })
    }
    return opening
  }
}

/** What publication and the review view need: the queue's database and the workspace library. */
export interface ImportReviewHost {
  queue: ImportQueue
  library: WorkspaceItems
}

/**
 * Opens the import queue's database on first use, beside the same workspace library, and keeps it
 * for the process; a failed open is retried on the next call. It runs no worker and no
 * housekeeping: the editor's worker does both.
 */
export function importReviewOpener(options: {
  env: NodeJS.ProcessEnv
  library: WorkspaceItems
}): () => Promise<ImportReviewHost> {
  let opening: Promise<ImportReviewHost> | null = null
  return () => {
    if (!opening) {
      const attempt = ImportQueue.open({
        databasePath: resolveDefaultDatabasePath(options.env),
      }).then((queue) => ({ queue, library: options.library }))
      opening = attempt
      attempt.catch(() => {
        if (opening === attempt) opening = null
      })
    }
    return opening
  }
}
