import { randomUUID } from 'node:crypto'
import {
  captureRegistryVersions,
  type DetachedScene,
  effectIds,
  openDetachedScene,
  type SceneSnapshot,
} from '@pascal-app/core/runtime'
import { SceneBridge } from './scene-bridge'

const EMPTY: SceneSnapshot = {
  nodes: {},
  rootNodeIds: [],
  collections: {},
  materials: {},
  installedPlugins: [],
}

/**
 * A scene of one MCP session's own. The editor's store (`liveSceneRuntime`) is one per process, so
 * a server serving several sessions over it shows each session's scene to the others: a project
 * made in one session saved the scene another had loaded. A detached scene has its own store,
 * history and support index; its ids come from a random seed, so they are unique across sessions.
 */
export function openSessionScene(): DetachedScene {
  return openDetachedScene(EMPTY, {
    base: { kind: 'draft', id: `session_${randomUUID()}`, updatedAt: new Date().toISOString() },
    context: {
      activeLevelId: null,
      selection: [],
      units: 'metric',
      catalogVersion: 'session',
      registryVersions: captureRegistryVersions(),
    },
    ids: effectIds(randomUUID()),
  })
}

/** A bridge over a new session scene, holding `sceneJson` or else the default scaffold. */
export function createSessionBridge(sceneJson?: string): SceneBridge {
  const bridge = new SceneBridge({ runtime: openSessionScene() })
  if (sceneJson) bridge.loadJSON(sceneJson)
  else bridge.loadDefault()
  bridge.clearHistory()
  return bridge
}
