import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { type AssetInput, artifactHash, artifactUrl, isEmbeddedItemGlb } from '@pascal-app/core'
import {
  type AssetCatalogSource,
  createAssetViewLoader,
  searchAssetList,
} from '@pascal-app/core/agent-operations'
import { z } from 'zod'
import { DiskArtifactStore } from './disk-artifact-store'

const idPattern = /^workspace_[0-9a-f]{32}$/
const size = z.number().positive()
const triple = z.tuple([z.number(), z.number(), z.number()])
export const workspaceItemInput = z.object({
  name: z.string().trim().min(1).max(100),
  dimensions: z.tuple([size, size, size]),
  offset: triple,
  scale: size,
})

/** A listing as `save` writes it. Anything else in the directory is skipped, never trusted. */
const storedItem = z.object({
  id: z.string().regex(idPattern),
  name: z.string().min(1).max(100),
  dimensions: z.tuple([size, size, size]),
  offset: triple,
  scale: z.tuple([size, size, size]),
  category: z.string(),
  tags: z.array(z.string()),
  source: z.literal('mine'),
  isDraft: z.boolean(),
  src: z.string().startsWith('artifact://'),
  thumbnail: z.string(),
})
const READ_BATCH = 32
/** A listing's picture: a JPEG (the editor's upload) or a PNG (an import's preview). */
export const MAX_PICTURE_BYTES = 256 * 1024
const JPEG = [0xff, 0xd8, 0xff]
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const pictureType = (bytes: Uint8Array) =>
  JPEG.every((b, i) => bytes[i] === b)
    ? 'image/jpeg'
    : PNG.every((b, i) => bytes[i] === b)
      ? 'image/png'
      : null

const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

/** The standalone editor and MCP share this directory beside the scene database. */
export class WorkspaceItems {
  private readonly directory: string
  readonly artifacts: DiskArtifactStore

  constructor(databasePath: string) {
    this.directory = `${resolve(databasePath)}.items`
    this.artifacts = new DiskArtifactStore(databasePath)
  }

  // One unreadable or foreign file must not take down every search: it is skipped.
  private async read(id: string): Promise<AssetInput | null> {
    if (!idPattern.test(id)) return null
    let text: string
    try {
      text = await readFile(join(this.directory, id), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    try {
      const item = storedItem.safeParse(JSON.parse(text))
      return item.success && item.data.id === id ? item.data : null
    } catch {
      return null
    }
  }

  async list(): Promise<AssetInput[]> {
    let ids: string[]
    try {
      ids = await readdir(this.directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const items: AssetInput[] = []
    for (let start = 0; start < ids.length; start += READ_BATCH) {
      const batch = await Promise.all(
        ids.slice(start, start + READ_BATCH).map((id) => this.read(id)),
      )
      for (const item of batch) if (item) items.push(item)
    }
    return items.sort((a, b) => a.name.localeCompare(b.name))
  }

  async save(input: z.infer<typeof workspaceItemInput>, model: Uint8Array, picture?: Uint8Array) {
    const parsed = workspaceItemInput.safeParse(input)
    if (!parsed.success || !isEmbeddedItemGlb(model)) return null
    if (picture && (picture.byteLength > MAX_PICTURE_BYTES || !pictureType(picture))) return null
    const { name, dimensions, offset, scale } = parsed.data
    const modelHash = hash(model)
    const id = `workspace_${hash(JSON.stringify([modelHash, parsed.data])).slice(0, 32)}`
    const pictureHash = picture && hash(picture)
    const item: AssetInput = {
      id,
      name,
      dimensions,
      offset,
      scale: [scale, scale, scale],
      category: 'furniture',
      tags: ['workspace', 'floor'],
      source: 'mine',
      isDraft: true,
      src: artifactUrl(modelHash),
      thumbnail: pictureHash ? artifactUrl(pictureHash) : '/icons/cube.webp',
    }
    await this.artifacts.put(modelHash, model)
    if (picture && pictureHash) await this.artifacts.put(pictureHash, picture)
    await mkdir(this.directory, { recursive: true })
    const temp = join(this.directory, `.${randomUUID()}`)
    try {
      await writeFile(temp, JSON.stringify(item), { flag: 'wx' })
      await rename(temp, join(this.directory, id))
    } finally {
      await rm(temp, { force: true })
    }
    return item
  }

  async unlist(id: string) {
    if (!idPattern.test(id)) return false
    // Placed nodes keep their own metadata and still reference the immutable bytes.
    await rm(join(this.directory, id), { force: true })
    return true
  }

  catalog(builtIns: readonly AssetInput[]): AssetCatalogSource {
    return {
      search: async (query) => searchAssetList([...builtIns, ...(await this.list())], query),
      byId: async (ids) => {
        const matches = await Promise.all(
          ids.map((id) => builtIns.find((item) => item.id === id) ?? this.read(id)),
        )
        return matches.filter((item): item is AssetInput => item !== null)
      },
    }
  }

  views() {
    const localHash = (url: string) => {
      const key = artifactHash(url)
      if (!key) throw new Error('No local item file')
      return key
    }
    return createAssetViewLoader({
      range: async (url, start, end) => this.artifacts.readRange(localHash(url), start, end),
      picture: async (url) => {
        const bytes = await this.artifacts.read(localHash(url))
        if (!bytes) throw new Error('Missing item picture')
        return `data:${pictureType(bytes) ?? 'image/jpeg'};base64,${Buffer.from(bytes).toString('base64')}`
      },
    })
  }
}
