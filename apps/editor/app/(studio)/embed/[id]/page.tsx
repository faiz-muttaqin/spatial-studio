import type { SceneGraph } from '@pascal-app/editor'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { cache } from 'react'
import { EmbedViewer } from '@/components/embed-viewer'
import { WalkViewer } from '@/components/walk-viewer'
import { type ShareView, sceneShareView } from '@/lib/scene-sharing'
import { getSceneOperations } from '@/lib/scene-store-server'

export const dynamic = 'force-dynamic'

interface SharedScene {
  name: string
  graph: SceneGraph
  view: ShareView
}

// Metadata and the page both need the scene; `cache` loads it once per request.
const loadSharedScene = cache(async (id: string): Promise<SharedScene | null> => {
  // The id of a private scene, or of none, is a 404.
  const view = await sceneShareView(id)
  if (!view) return null
  const operations = await getSceneOperations()
  const scene = (await operations.loadStoredScene(id)) as Omit<SharedScene, 'view'> | null
  return scene && { name: scene.name, graph: scene.graph, view }
})

export async function generateMetadata({ params }: PageProps<'/embed/[id]'>): Promise<Metadata> {
  const { id } = await params
  const scene = await loadSharedScene(id)
  return {
    title: scene ? `${scene.name} · Pascal` : 'Pascal',
    robots: { index: false },
  }
}

export default async function EmbedPage({ params, searchParams }: PageProps<'/embed/[id]'>) {
  const [{ id }, { ui }] = await Promise.all([params, searchParams])
  const scene = await loadSharedScene(id)
  if (!scene) notFound()
  // The owner's choice, read from the share itself: nothing in the address widens it.
  if (scene.view === 'walk') return <WalkViewer graph={scene.graph} id={id} name={scene.name} />
  // `?ui=0` is the bare 3D view: no header, controls bar or 3D/2D switcher.
  const chrome = ui !== '0' && ui !== 'false'
  return <EmbedViewer chrome={chrome} graph={scene.graph} id={id} name={scene.name} />
}
