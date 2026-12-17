import { artifactUrl } from '@pascal-app/core'
import {
  type ChromiumSceneRendererOptions,
  createChromiumSceneRenderer,
  type RenderRequest,
} from '@spatial-studio/scene-view'
import {
  DEFAULT_PREVIEW_TIMEOUT_MS,
  PREVIEW_PX,
  type PreviewModel,
  type PreviewRenderer,
} from './preview'

const FIELD_OF_VIEW_DEG = 35
/** The editor's own item picture looks from here (`apps/editor/lib/import-item.ts`). */
const VIEW_DIRECTION = [1, 0.8, 1.5].map((n, _, v) => n / Math.hypot(...v)) as [
  number,
  number,
  number,
]

const node = (
  id: string,
  type: string,
  parentId: string | null,
  extra: Record<string, unknown>,
) => ({
  object: 'node',
  id,
  type,
  parentId,
  visible: true,
  metadata: {},
  ...extra,
})

/**
 * One admitted model as the viewer draws it: an item, base centred on the origin as the library
 * places it, alone on one floor, its asset served by its hash (`artifact://`), and a camera that
 * frames its bounds.
 */
export function previewRequest(model: PreviewModel): RenderRequest {
  const { min, max } = model.bounds
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]] as [number, number, number]
  const radius = Math.hypot(...size) / 2
  const reach = radius * 4 + 5
  const target: [number, number, number] = [0, size[1] / 2, 0]
  const distance = (radius / Math.sin(((FIELD_OF_VIEW_DEG / 2) * Math.PI) / 180)) * 1.15
  const nodes = {
    site_preview: node('site_preview', 'site', null, {
      polygon: {
        type: 'polygon',
        points: [
          [-reach, -reach],
          [reach, -reach],
          [reach, reach],
          [-reach, reach],
        ],
      },
      children: ['building_preview'],
    }),
    building_preview: node('building_preview', 'building', 'site_preview', {
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      children: ['level_preview'],
    }),
    level_preview: node('level_preview', 'level', 'building_preview', {
      name: 'Preview',
      level: 0,
      children: ['item_preview'],
    }),
    item_preview: node('item_preview', 'item', 'level_preview', {
      name: model.name,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      children: [],
      asset: {
        id: 'import-preview',
        category: 'furniture',
        name: model.name,
        thumbnail: '',
        src: artifactUrl(model.sha256),
        dimensions: size,
        offset: [-(min[0] + max[0]) / 2, -min[1], -(min[2] + max[2]) / 2],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
    }),
  }
  return {
    scene: { nodes, rootNodeIds: ['site_preview'] },
    pose: {
      projection: 'perspective',
      position: target.map((t, axis) => t + VIEW_DIRECTION[axis]! * distance) as [
        number,
        number,
        number,
      ],
      target,
      fov: FIELD_OF_VIEW_DEG,
    },
    size: { w: PREVIEW_PX, h: PREVIEW_PX },
  }
}

/**
 * Previews drawn by the headless Chromium `view_scene` uses (`@spatial-studio/scene-view`). The
 * page reads the model being drawn by its hash, from memory, and nothing else of the import: it
 * never sees the attempt directory. One picture at a time; one more may wait, so a preview after
 * one that was cut short waits for the page instead of being refused.
 */
export function sceneViewPreviewRenderer(
  options: Omit<ChromiumSceneRendererOptions, 'artifacts' | 'maxQueue'> = {},
): PreviewRenderer & { close(): Promise<void> } {
  const drawing = new Map<string, Uint8Array>()
  const renderer = createChromiumSceneRenderer({
    timeoutMs: DEFAULT_PREVIEW_TIMEOUT_MS,
    ...options,
    maxQueue: 1,
    artifacts: { read: async (sha256) => drawing.get(sha256) ?? null },
  })
  return {
    async render(model, signal) {
      drawing.set(model.sha256, model.data)
      try {
        return (await renderer.render(previewRequest(model), signal)).png
      } finally {
        drawing.delete(model.sha256)
      }
    },
    close: () => renderer.close(),
  }
}
