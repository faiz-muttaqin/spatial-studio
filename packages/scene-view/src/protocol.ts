import type {
  SceneViewInterior,
  SceneViewLighting,
  SceneViewPose,
  SceneViewPresentation,
} from '@pascal-app/core/agent-operations'

/** A scene as the viewer loads it: the graph, its material palette and collections. */
export type RenderScene = {
  nodes: Record<string, unknown>
  rootNodeIds: string[]
  collections?: Record<string, unknown>
  materials?: Record<string, unknown>
  installedPlugins?: unknown[]
}

/** One picture of a scene, as `view_scene` plans it. */
export type RenderRequest = {
  scene: RenderScene
  pose: SceneViewPose
  size: { w: number; h: number }
  /** A look inside this floor: the rest of the house left out, its walls cut. */
  interior?: SceneViewInterior
  presentation?: SceneViewPresentation
  /** The light to render in; the scene's own when absent. */
  lighting?: SceneViewLighting
}

export type RenderResult = {
  png: Uint8Array
  width: number
  height: number
  presentation?: SceneViewPresentation
}

/** What the page returns to the driver: the picture as base64, since a page cannot hand over bytes. */
export type PageCapture = {
  png: string
  width: number
  height: number
  presentation?: SceneViewPresentation
}

/** What the page exposes on `window.pascalRender` for the driver. */
export type PageApi = {
  ready: boolean
  load(scene: RenderScene): Promise<void>
  capture(request: Omit<RenderRequest, 'scene'>): Promise<PageCapture>
}

export type SceneRenderer = {
  render(request: RenderRequest, signal?: AbortSignal): Promise<RenderResult>
  /** Stops the browser, if one is running. A later render starts it again. */
  close(): Promise<void>
}

/** A refusal the agent can act on, with the code `view_scene` reports. */
export class RenderUnavailableError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'RenderUnavailableError'
    this.code = code
  }
}
