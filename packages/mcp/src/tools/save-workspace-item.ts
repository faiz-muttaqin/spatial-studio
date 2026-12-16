import type { McpServer } from '@modelcontextprotocol/server'
import { type AnyNodeId, artifactUrl, MAX_ITEM_BYTES } from '@pascal-app/core'
import { saveWorkspaceItemTool } from '@pascal-app/core/agent-tools'
import { ItemNode } from '@pascal-app/core/schema'
import { z } from 'zod'
import type { SceneOperations } from '../operations'
import type { WorkspaceItems } from '../storage/workspace-items'
import { ADDITIVE_TOOL_ANNOTATIONS } from './annotations'
import { toolError } from './errors'

export function registerSaveWorkspaceItem(
  server: McpServer,
  operations: SceneOperations,
  library: WorkspaceItems,
) {
  const { name, title, description, input } = saveWorkspaceItemTool
  server.registerTool(
    name,
    {
      title,
      description,
      inputSchema: z.object(input),
      annotations: ADDITIVE_TOOL_ANNOTATIONS,
    },
    async (args) => {
      const node = ItemNode.safeParse(operations.getNode(args.nodeId as AnyNodeId)).data
      if (
        !node?.source ||
        node.asset.attachTo ||
        node.asset.src !== artifactUrl(node.source.artifact)
      ) {
        return toolError('Choose a floor item created with add_object.', {
          code: 'unsupported_item',
        })
      }
      const key = node.source.artifact
      const size = await library.artifacts.size(key)
      const bytes = size && size <= MAX_ITEM_BYTES ? await library.artifacts.read(key) : null
      // The compiler measured these bounds from the GLB itself; the node's own dimensions can
      // have been edited since (apply_patch), so they would misreport the saved model.
      const { min, max } = node.source.manifest.bounds
      const dimensions: [number, number, number] = [
        max[0] - min[0],
        max[1] - min[1],
        max[2] - min[2],
      ]
      const item =
        bytes &&
        (await library.save({ name: args.name, dimensions, offset: [0, 0, 0], scale: 1 }, bytes))
      if (!item)
        return toolError('The compiled model must be an available embedded GLB up to 16 MiB.', {
          code: 'invalid_model',
        })
      const result = { assetId: item.id, name: item.name, dimensions: item.dimensions }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        structuredContent: result,
      }
    },
  )
}
