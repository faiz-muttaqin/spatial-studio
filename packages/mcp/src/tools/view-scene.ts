import type { McpServer } from '@modelcontextprotocol/server'
import {
  confirmSceneViewLight,
  confirmSceneViewPresentation,
  type SceneViewCrop,
  type SceneViewInterior,
  type SceneViewLighting,
  type SceneViewPose,
  type SceneViewPresentation,
  type SceneViewSun,
  sceneViewNote,
  sceneViewPlan,
} from '@pascal-app/core/agent-operations'
import { refuse, surfaceDescription, viewSceneTool } from '@pascal-app/core/agent-tools'
import type { AnyNode } from '@pascal-app/core/schema'
import { z } from 'zod'
import type { SceneOperations } from '../operations'
import { READ_ONLY_TOOL_ANNOTATIONS } from './annotations'
import { refusalResult } from './errors'

/** A picture of the scene, rendered by an editor tab open on the project. */
export type SceneViewCapture = {
  image: Uint8Array
  mimeType: string
  width: number
  height: number
  /** Which tab rendered it, and when: the scene as that tab showed it then. */
  tab: string
  capturedAt: string
  presentation?: SceneViewPresentation
  /** The sun and exposure the host applied, when they were asked for. */
  sun?: SceneViewSun
  exposure?: number
  /** The host's id of the picture it kept, these exact pixels: a later call can name the frame. */
  viewId?: string
}

/**
 * Asks an editor open on the project for a picture, the MCP having no renderer of its own. Refuses
 * `editor_tab_required` when none answers.
 */
export type SceneViewHost = {
  /**
   * The host draws the session's own scene, saved or not, so a view needs no project open: its
   * `projectId` is then empty when the session has none. Without it the host draws the project
   * as an editor tab shows it.
   */
  rendersSessionScene?: boolean
  capture(request: {
    projectId: string
    pose: SceneViewPose
    size: { w: number; h: number }
    /** A look inside this floor: the editor leaves the rest out and cuts everything on it. */
    interior?: SceneViewInterior
    presentation?: SceneViewPresentation
    /** The light to render it in; the host's usual when absent. */
    lighting?: SceneViewLighting
    /** The sun placed for this picture; answer with it once applied. */
    sun?: SceneViewSun
    /** Stops over (+) or under (-) the automatic exposure; answer with it once applied. */
    exposure?: number
    /** Aborted when the client gives up on the call: a host that can stops drawing. */
    signal?: AbortSignal
  }): Promise<SceneViewCapture>
  /** Crops the reference photo to a region; without it a view with a photo is refused. */
  crop?(
    request: SceneViewCrop,
  ): Promise<{ image: Uint8Array; mimeType: string; width: number; height: number }>
}

export function registerViewScene(
  server: McpServer,
  operations: SceneOperations,
  views?: SceneViewHost,
) {
  server.registerTool(
    viewSceneTool.name,
    {
      title: viewSceneTool.title,
      description: surfaceDescription(viewSceneTool, 'mcp'),
      inputSchema: z.object(viewSceneTool.input),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (input, context) => {
      try {
        if (!views)
          refuse(
            'view_unavailable',
            'This Pascal server has no editor to render with: take sizes and counts from the tools.',
          )
        const projectId = operations.getActiveScene()?.projectId
        if (!projectId && !views!.rendersSessionScene)
          refuse('no_project', 'This session has no project open to look at: load or create one.')
        // No view of the person's here: core refuses camera 'current' without one.
        const { pose, size, crop, interior, presentation, lighting, sun, exposure } = sceneViewPlan(
          operations.getNodes() as Record<string, AnyNode>,
          input,
        )
        if (crop && !views!.crop)
          refuse(
            'photo_crop_unavailable',
            'This Pascal server cannot crop a photo: crop the region yourself and lay it beside the view.',
          )
        const [shot, cropped] = await Promise.all([
          views!.capture({
            projectId: projectId ?? '',
            pose,
            size,
            ...(interior ? { interior } : {}),
            ...(presentation ? { presentation } : {}),
            ...(lighting ? { lighting } : {}),
            ...(sun ? { sun } : {}),
            ...(exposure ? { exposure } : {}),
            signal: context.mcpReq.signal,
          }),
          crop ? views!.crop!(crop) : undefined,
        ])
        confirmSceneViewPresentation(presentation, shot.presentation)
        confirmSceneViewLight({ sun, exposure }, shot)
        const payload = {
          status: 'viewed',
          camera: pose,
          size: { width: shot.width, height: shot.height },
          tab: shot.tab,
          capturedAt: shot.capturedAt,
          ...(shot.viewId ? { viewId: shot.viewId } : {}),
          ...(shot.presentation ? { presentation: shot.presentation } : {}),
          ...(shot.sun ? { sun: shot.sun } : {}),
          ...(shot.exposure ? { exposure: shot.exposure } : {}),
          note: sceneViewNote(
            operations.getNodes() as Record<string, AnyNode>,
            interior,
            pose,
            sun,
          ),
          ...(crop && cropped
            ? {
                photoRegion: crop.region,
                photoCropSize: { width: cropped.width, height: cropped.height },
              }
            : {}),
        }
        const image = (data: Uint8Array, mimeType: string) => ({
          type: 'image' as const,
          data: Buffer.from(data).toString('base64'),
          mimeType,
        })
        return {
          content: cropped
            ? [
                { type: 'text' as const, text: JSON.stringify(payload) },
                { type: 'text' as const, text: 'The model, from the view:' },
                image(shot.image, shot.mimeType),
                { type: 'text' as const, text: 'The photo, cropped to the region:' },
                image(cropped.image, cropped.mimeType),
              ]
            : [
                image(shot.image, shot.mimeType),
                { type: 'text' as const, text: JSON.stringify(payload) },
              ],
        }
      } catch (error) {
        return refusalResult(error)
      }
    },
  )
}
