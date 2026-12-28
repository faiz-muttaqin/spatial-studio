// The headless picture page plus one extra call that saves the loaded scene as a GLB. It reuses the
// editor's portable export, so it lives in tools/: the production picture page must not bundle it.
import '../../packages/scene-view-page/src/main'
import { sceneRegistry, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import type { Object3D } from 'three'
import { exportSceneToGlb, waitForExportGeometry } from '../../packages/editor/src/lib/glb-export'

function sceneRendererGroup(): Object3D {
  for (const object of sceneRegistry.nodes.values()) {
    let current: Object3D | null = object
    while (current && current.name !== 'scene-renderer') current = current.parent
    if (current) return current
  }
  throw new Error('The loaded scene has nothing to export.')
}

async function exportGlb(): Promise<{ glb: string; warnings: string[] }> {
  const viewer = useViewer.getState()
  viewer.setWallMode('up')
  viewer.setLevelMode('stacked')
  viewer.setTextures(true)
  viewer.setColorPreset('clay')
  const warnings: string[] = []
  // Instanced kinds (plants) swap their invisible proxy for real geometry while exporting.
  viewer.setExporting(true)
  try {
    const nodes = useScene.getState().nodes
    await waitForExportGeometry(nodes, {})
    const buffer = await exportSceneToGlb(sceneRendererGroup(), nodes, {
      onWarning: (warning) => warnings.push(warning),
    })
    const bytes = new Uint8Array(buffer)
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return { glb: btoa(binary), warnings }
  } finally {
    viewer.setExporting(false)
  }
}

Object.assign(window, { pascalExport: exportGlb })
