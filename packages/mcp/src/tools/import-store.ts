import { ImportUploadStore, type ImportUploadStoreOptions } from '../imports/upload'

/**
 * Opens the import upload store on first use and keeps it for the process; a failed open is not
 * kept, so the next call tries again. A host that serves the import tools passes this as
 * `ImportToolsHost.store`.
 *
 * File bodies arrive at the editor, whose store sweeps every minute; a server that only declares,
 * reads and cancels jobs needs no sweep of its own, so pass `sweepIntervalMs: 0` there (the store
 * still finishes what a crash left once, when it opens).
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
