import {
  type ImportRefusal,
  type IssuedUploadWithUrl,
  reissueUpload,
  uploadFile,
} from './import-client'

/** One picked file of a job this page is sending. */
export interface LocalUpload {
  fileId: string
  path: string
  bytes: number
  status: 'waiting' | 'sending' | 'received' | 'failed'
  sent: number
  refusal: ImportRefusal | null
}

interface Entry extends LocalUpload {
  file: Blob
  /** The capability to use next; spent once a body is sent with it. */
  upload: IssuedUploadWithUrl | null
}

export interface ImportUploadsDeps {
  uploadFile: typeof uploadFile
  reissueUpload: typeof reissueUpload
}

type Snapshot = ReadonlyMap<string, readonly LocalUpload[]>

/**
 * The files this page is sending, by job, kept outside React so an upload carries on while the
 * panel is closed. Files go one at a time: the server takes a few bodies at once per process and
 * answers 429 beyond that, and one at a time keeps each file's progress readable.
 */
export class ImportUploads {
  private readonly entries = new Map<string, Entry[]>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly listeners = new Set<() => void>()
  private snapshot: Snapshot = new Map()

  constructor(private readonly deps: ImportUploadsDeps = { uploadFile, reissueUpload }) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): Snapshot => this.snapshot

  /** Sends every file of a newly declared job in turn; resolves when each has an outcome. */
  async start(jobId: string, files: { upload: IssuedUploadWithUrl; file: Blob }[]): Promise<void> {
    this.entries.set(
      jobId,
      files.map(({ upload, file }) => ({
        fileId: upload.fileId,
        path: upload.path,
        bytes: upload.bytes,
        status: 'waiting',
        sent: 0,
        refusal: null,
        file,
        upload,
      })),
    )
    this.publish()
    const signal = this.signal(jobId)
    for (const { upload } of files) {
      if (signal.aborted) break
      await this.send(jobId, upload.fileId, signal)
    }
  }

  /** A new capability for a failed file, then its body again. */
  async retry(jobId: string, fileId: string): Promise<void> {
    const entry = this.find(jobId, fileId)
    if (!entry || entry.status === 'sending' || entry.status === 'received') return
    this.update(jobId, fileId, { status: 'sending', sent: 0, refusal: null })
    const issued = await this.deps.reissueUpload(jobId, fileId)
    if (!issued.ok) {
      this.update(jobId, fileId, { status: 'failed', refusal: issued })
      return
    }
    this.update(jobId, fileId, { upload: issued.upload })
    await this.send(jobId, fileId, this.signal(jobId))
  }

  /** Stops the body in flight and every file still waiting; the job itself is not cancelled. */
  abort(jobId: string): void {
    this.controllers.get(jobId)?.abort()
    for (const entry of this.entries.get(jobId) ?? [])
      if (entry.status === 'waiting')
        this.update(jobId, entry.fileId, {
          status: 'failed',
          refusal: { ok: false, code: 'cancelled', status: 0 },
        })
  }

  private async send(jobId: string, fileId: string, signal: AbortSignal): Promise<void> {
    const entry = this.find(jobId, fileId)
    if (!entry?.upload) return
    const upload = entry.upload
    this.update(jobId, fileId, { status: 'sending', sent: 0, refusal: null, upload: null })
    const result = await this.deps.uploadFile(upload, entry.file, {
      signal,
      onProgress: (sent) => this.update(jobId, fileId, { sent }),
    })
    if (result.ok) {
      this.update(jobId, fileId, { status: 'received', sent: entry.bytes })
    } else {
      this.update(jobId, fileId, { status: 'failed', refusal: result })
    }
  }

  /** The job's current signal; a retry after an abort starts a new one. */
  private signal(jobId: string): AbortSignal {
    let controller = this.controllers.get(jobId)
    if (!controller || controller.signal.aborted) {
      controller = new AbortController()
      this.controllers.set(jobId, controller)
    }
    return controller.signal
  }

  private find(jobId: string, fileId: string): Entry | undefined {
    return this.entries.get(jobId)?.find((entry) => entry.fileId === fileId)
  }

  private update(jobId: string, fileId: string, patch: Partial<Entry>): void {
    const list = this.entries.get(jobId)
    if (!list) return
    this.entries.set(
      jobId,
      list.map((entry) => (entry.fileId === fileId ? { ...entry, ...patch } : entry)),
    )
    this.publish()
  }

  private publish(): void {
    this.snapshot = new Map(
      [...this.entries].map(([jobId, list]) => [
        jobId,
        list.map(({ file: _file, upload: _upload, ...visible }) => visible),
      ]),
    )
    for (const listener of this.listeners) listener()
  }
}

/** The page's one queue. */
export const importUploads = new ImportUploads()
