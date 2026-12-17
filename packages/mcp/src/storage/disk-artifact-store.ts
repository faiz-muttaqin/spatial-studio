import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/** Immutable artifacts beside the SQLite scene database. */
export class DiskArtifactStore {
  readonly directory: string

  constructor(projectPath: string) {
    this.directory = `${resolve(projectPath)}.artifacts`
  }

  private path(sha256: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Invalid artifact hash')
    return join(this.directory, sha256)
  }

  async put(sha256: string, bytes: ArrayBuffer | Uint8Array): Promise<void> {
    const path = this.path(sha256)
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    if (createHash('sha256').update(data).digest('hex') !== sha256) {
      throw new Error('Artifact hash mismatch')
    }
    await mkdir(this.directory, { recursive: true })
    const temporary = join(this.directory, `.${randomUUID()}`)
    try {
      await writeFile(temporary, data, { flag: 'wx' })
      // A hard link publishes complete bytes atomically without replacing another writer's file.
      await link(temporary, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    } finally {
      await rm(temporary, { force: true })
    }
  }

  /** The stored size in bytes, or null when the artifact is not here. */
  async size(sha256: string): Promise<number | null> {
    try {
      return (await stat(this.path(sha256))).size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async readRange(sha256: string, start: number, end: number): Promise<Uint8Array> {
    const file = await open(this.path(sha256), 'r')
    try {
      const buffer = Buffer.alloc(end - start)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(
          buffer,
          offset,
          buffer.length - offset,
          start + offset,
        )
        if (!bytesRead) break
        offset += bytesRead
      }
      return buffer.subarray(0, offset)
    } finally {
      await file.close()
    }
  }

  async read(sha256: string): Promise<Uint8Array | null> {
    try {
      return await readFile(this.path(sha256))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
}
