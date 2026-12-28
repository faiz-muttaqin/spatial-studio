import { refuse } from '@pascal-app/core/agent-tools'
import type { RenderScene, SceneRenderer } from '@spatial-studio/scene-view'
import { RenderUnavailableError } from '@spatial-studio/scene-view'
import type { SceneViewHost } from './view-scene'

export type HeadlessSceneViewsOptions = {
  renderer: SceneRenderer
  /** The scene this session is working on, read at each view. */
  scene: () => RenderScene
  /**
   * The longest side, in pixels, a picture is taken at: a software renderer's time grows with
   * the pixels. A bigger request is scaled down to it and the answer reports the size it has.
   */
  maxPx?: number
}

/**
 * `view_scene` for a server with no editor open: the picture is drawn by a headless browser from
 * the session's own scene, so an agent sees what it built before it is saved, and a person need
 * not be signed in.
 */
export function headlessSceneViews(options: HeadlessSceneViewsOptions): SceneViewHost {
  return {
    rendersSessionScene: true,
    async capture({ pose, size, interior, presentation, lighting, sun, exposure, signal }) {
      const scale = options.maxPx ? Math.min(1, options.maxPx / Math.max(size.w, size.h)) : 1
      const drawn = {
        w: Math.max(64, Math.round(size.w * scale)),
        h: Math.max(64, Math.round(size.h * scale)),
      }
      try {
        const shot = await options.renderer.render(
          {
            scene: options.scene(),
            pose,
            size: drawn,
            ...(interior ? { interior } : {}),
            ...(presentation ? { presentation } : {}),
            ...(lighting ? { lighting } : {}),
            ...(sun ? { sun } : {}),
            ...(exposure ? { exposure } : {}),
          },
          signal,
        )
        return {
          image: shot.png,
          mimeType: 'image/png',
          width: shot.width,
          height: shot.height,
          tab: 'headless-chromium',
          capturedAt: new Date().toISOString(),
          ...(shot.presentation ? { presentation: shot.presentation } : {}),
          ...(shot.sun ? { sun: shot.sun } : {}),
          ...(shot.exposure ? { exposure: shot.exposure } : {}),
        }
      } catch (error) {
        if (error instanceof RenderUnavailableError) refuse(error.code, error.message)
        throw error
      }
    },
  }
}
