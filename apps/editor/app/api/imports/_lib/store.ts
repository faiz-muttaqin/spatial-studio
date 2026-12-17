import type { ImportUploadStore } from '@pascal-app/mcp/imports/upload'

const STORE = Symbol.for('spatial-studio.import-upload-store')
type Holder = { [STORE]?: Promise<ImportUploadStore> }

/**
 * One store per process, kept on `globalThis`: Next may bundle each route on its own, and a cancel
 * has to reach the receiver of the same process to stop a body mid-stream. A failed open is not
 * cached, so the next request tries again.
 */
export function getImportUploadStore(): Promise<ImportUploadStore> {
  const holder = globalThis as Holder
  let opening = holder[STORE]
  if (!opening) {
    opening = import('@pascal-app/mcp/imports/upload').then((mod) =>
      mod.ImportUploadStore.open({ env: process.env }),
    )
    holder[STORE] = opening
    const attempt = opening
    attempt.catch(() => {
      if (holder[STORE] === attempt) delete holder[STORE]
    })
  }
  return opening
}

/** Test-only: route tests inject a store built from source, with their own clock or disk. */
export function __setImportUploadStoreForTests(store: ImportUploadStore | null): void {
  const holder = globalThis as Holder
  if (store) holder[STORE] = Promise.resolve(store)
  else delete holder[STORE]
}
