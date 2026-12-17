import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { artifactHash, artifactUrl } from '@pascal-app/core'
import { ItemNode } from '@pascal-app/core/schema'
import { createSessionBridge } from '../bridge/session-scene'
import { createPascalMcpServer } from '../server'
import { builtInCatalog } from '../tools/asset-catalog'
import { WorkspaceItems } from './workspace-items'

const metadata = {
  name: 'Walnut box',
  dimensions: [0.4, 0.3, 0.25] as [number, number, number],
  scale: 0.5,
  offset: [0, 0.25, 0] as [number, number, number],
}
// Most catalog models are Draco-compressed, which new uploads no longer accept; this one is not.
const file = join(import.meta.dir, '../../../../apps/editor/public/items/bean-bag/model.glb')

test('an open MCP session sees editor uploads and unlisting leaves placed artifacts readable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-library-'))
  const db = join(dir, 'scene.db')
  const editor = new WorkspaceItems(db)
  const library = new WorkspaceItems(db)
  const bridge = createSessionBridge()
  const server = createPascalMcpServer({
    bridge,
    workspaceItems: library,
    catalog: library.catalog(builtInCatalog),
    assetViews: library.views(),
  })
  const client = new Client({ name: 'workspace-test', version: '1' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  try {
    await Promise.all([server.connect(left), client.connect(right)])
    const search = async () =>
      (
        await client.callTool({
          name: 'search_assets',
          arguments: { queries: [{ query: 'workspace walnut' }] },
        })
      ).structuredContent
    expect(await search()).toMatchObject({ total: 0 })
    const bytes = await readFile(file)
    const picture = new Uint8Array([255, 216, 255, 217])
    const saved = await editor.save(metadata, bytes, picture)
    expect(saved).not.toBeNull()
    expect(await search()).toMatchObject({
      total: 1,
      groups: [{ results: [{ id: saved!.id, dimensions: metadata.dimensions }] }],
    })
    const result = await client.callTool({ name: 'view_assets', arguments: { ids: [saved!.id] } })
    expect(result.content).toContainEqual({
      type: 'image',
      mimeType: 'image/jpeg',
      data: Buffer.from(picture).toString('base64'),
    })
    expect(
      (await library.catalog(builtInCatalog).byId(['sofa', saved!.id])).map((item) => item.name),
    ).toEqual(['Sofa', metadata.name])
    expect(await editor.unlist('../scene.db')).toBe(false)
    expect(await editor.unlist(saved!.id)).toBe(true)
    expect(await search()).toMatchObject({ total: 0 })
    expect(await library.artifacts.read(artifactHash(saved!.src)!)).toEqual(bytes)
    const compiled = ItemNode.parse({
      id: 'item_box',
      asset: { ...saved, scale: [1, 1, 1], offset: [0, 0, 0] },
      source: {
        kind: 'script',
        script: 'b'.repeat(64),
        artifact: artifactHash(saved!.src),
        manifest: { bounds: { min: [0, 0, 0], max: metadata.dimensions }, triangles: 12 },
      },
    })
    bridge.loadJSON({ nodes: { [compiled.id]: compiled }, rootNodeIds: [compiled.id] })
    const resultSave = await client.callTool({
      name: 'save_workspace_item',
      arguments: { nodeId: compiled.id, name: 'Saved walnut box' },
    })
    expect(resultSave.structuredContent).toMatchObject({ name: 'Saved walnut box' })
    const [copy] = await editor.list()
    expect(copy?.src).toEqual(saved!.src)
    expect(copy).not.toHaveProperty('script')
    expect(await search()).toMatchObject({ total: 1 })
  } finally {
    await client.close()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('refuses truncated GLBs, external resources and invalid dimensions before publishing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-invalid-'))
  try {
    const editor = new WorkspaceItems(join(dir, 'scene.db'))
    const model = await readFile(file)
    expect(await editor.save(metadata, model.subarray(0, -4))).toBeNull()
    expect(await editor.save({ ...metadata, dimensions: [1, -1, 1] }, model)).toBeNull()
    const end = 20 + model.readUInt32LE(12)
    const json = JSON.parse(model.toString('utf8', 20, end))
    json.images = [{ bufferView: 0, mimeType: 'image/png', uri: 'https://example.org/texture.png' }]
    const text = JSON.stringify(json)
    const chunk = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4))
    const external = Buffer.concat([model.subarray(0, 20), chunk, model.subarray(end)])
    external.writeUInt32LE(external.length, 8)
    external.writeUInt32LE(chunk.length, 12)
    expect(await editor.save(metadata, external)).toBeNull()
    expect(await editor.list()).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a broken or foreign file in the listing directory is skipped, not fatal to search', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-library-'))
  const db = join(dir, 'scene.db')
  const library = new WorkspaceItems(db)
  try {
    const saved = await library.save(metadata, await readFile(file))
    expect(saved).not.toBeNull()
    // A truncated listing, a listing that is not one, and a stray file someone left there.
    await writeFile(join(`${db}.items`, `workspace_${'a'.repeat(32)}`), '{"id":')
    await writeFile(
      join(`${db}.items`, `workspace_${'b'.repeat(32)}`),
      JSON.stringify({ name: 'x' }),
    )
    await writeFile(join(`${db}.items`, 'notes.txt'), 'hello')
    expect((await library.list()).map((item) => item.id)).toEqual([saved!.id])
    const found = await library.catalog(builtInCatalog).search({ text: 'workspace walnut' })
    expect(found.items.map((item) => item.id)).toEqual([saved!.id])
    expect(await library.catalog(builtInCatalog).byId([`workspace_${'a'.repeat(32)}`])).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// E-003: tightening admission applies to new files only. What an earlier version saved still loads.
test('a Draco upload is refused now, and an item saved earlier with Draco still lists, searches and reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-library-'))
  const db = join(dir, 'scene.db')
  const library = new WorkspaceItems(db)
  try {
    const draco = await readFile(
      join(import.meta.dir, '../../../../apps/editor/public/items/sofa/model.glb'),
    )
    expect(await library.save(metadata, draco)).toBeNull()
    expect(await library.list()).toEqual([])

    // Written the way an earlier version saved it: the bytes in the artifact store, a listing beside them.
    const modelHash = createHash('sha256').update(draco).digest('hex')
    await library.artifacts.put(modelHash, draco)
    const id = `workspace_${'c'.repeat(32)}`
    await mkdir(`${db}.items`, { recursive: true })
    await writeFile(
      join(`${db}.items`, id),
      JSON.stringify({
        id,
        name: 'Saved sofa',
        dimensions: [2, 1, 1],
        offset: [0, 0.5, 0],
        scale: [1, 1, 1],
        category: 'furniture',
        tags: ['workspace', 'floor'],
        source: 'mine',
        isDraft: true,
        src: artifactUrl(modelHash),
        thumbnail: '/icons/cube.webp',
      }),
    )
    expect((await library.list()).map((item) => item.id)).toEqual([id])
    expect((await library.catalog(builtInCatalog).byId([id])).map((item) => item.name)).toEqual([
      'Saved sofa',
    ])
    expect(Buffer.from((await library.artifacts.read(modelHash)) ?? [])).toEqual(draco)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a listing takes a JPEG or a PNG picture of at most 256 KiB, and shows it with its type', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-pictures-'))
  try {
    const library = new WorkspaceItems(join(dir, 'scene.db'))
    const bytes = await readFile(file)
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const saved = await library.save(metadata, bytes, png)
    expect(saved).not.toBeNull()
    const facts = await library.views()([saved!])
    expect(facts[saved!.id]?.picture).toBe(
      `data:image/png;base64,${Buffer.from(png).toString('base64')}`,
    )
    for (const picture of [
      new Uint8Array([0x47, 0x49, 0x46, 0x38]),
      new Uint8Array(256 * 1024 + 1).fill(0xff),
    ])
      expect(await library.save(metadata, bytes, picture)).toBeNull()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
