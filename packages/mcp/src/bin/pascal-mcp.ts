#!/usr/bin/env node
// Load shims FIRST so any subsequent core import sees the RAF polyfill.
import '../bridge/node-shims'

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { sdfChecksFromEnv, setSdfChecks } from '@pascal-app/core/usage-field'
import { chromiumFromEnv, createChromiumSceneRenderer } from '@spatial-studio/scene-view'
import { createSessionBridge } from '../bridge/session-scene'
import { version } from '../index'
import { createPascalMcpServer } from '../server'
import {
  createSceneStore,
  DiskArtifactStore,
  resolveDefaultDatabasePath,
  WorkspaceItems,
} from '../storage'
import { builtInCatalog } from '../tools/asset-catalog'
import { headlessSceneViews } from '../tools/headless-scene-views'
import { importStoreOpener } from '../tools/import-store'
import { localGeometryScripts } from '../tools/local-geometry-scripts'
import { connectHttp } from '../transports/http'
import { connectStdio } from '../transports/stdio'

const HELP = `pascal-mcp — MCP server for the Pascal editor

USAGE:
  pascal-mcp [--stdio | --http --port <n>] [--scene <path>]

OPTIONS:
  --stdio          Use stdio transport (default)
  --http           Use Streamable HTTP transport
  --port <n>       HTTP port (default 3917)
  --host <host>    HTTP bind host (default 127.0.0.1)
  --auth-token <t> Bearer token required for HTTP calls
  --cors-origin <o> Repeatable allowed HTTP CORS origin
  --scene <path>   Initial scene JSON to load
  --version        Print version
  --help           Print this help
`

/** Longest side of a picture, in pixels: a software renderer's time grows with them. */
const DEFAULT_VIEW_MAX_PX = 1280

function positiveInt(value: string | undefined): number | undefined {
  const parsed = Number.parseInt(value ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

/** The headless browser `view_scene` draws with, configured from the environment. */
function createViewRenderer(executablePath: string) {
  const artifacts = new DiskArtifactStore(resolveDefaultDatabasePath())
  return createChromiumSceneRenderer({
    executablePath,
    artifacts,
    ...(process.env.PASCAL_VIEW_PAGE_DIR ? { pageDir: process.env.PASCAL_VIEW_PAGE_DIR } : {}),
    ...(process.env.PASCAL_VIEW_ASSETS_DIR
      ? { assetsDir: process.env.PASCAL_VIEW_ASSETS_DIR }
      : {}),
    ...(process.env.PASCAL_VIEW_ASSETS_URL
      ? { assetsUrl: process.env.PASCAL_VIEW_ASSETS_URL }
      : {}),
    ...(positiveInt(process.env.PASCAL_VIEW_TIMEOUT_MS)
      ? { timeoutMs: positiveInt(process.env.PASCAL_VIEW_TIMEOUT_MS) }
      : {}),
  })
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      stdio: { type: 'boolean', default: false },
      http: { type: 'boolean', default: false },
      port: { type: 'string', default: '3917' },
      host: { type: 'string', default: '127.0.0.1' },
      'auth-token': { type: 'string' },
      'cors-origin': { type: 'string', multiple: true, default: [] },
      scene: { type: 'string' },
      help: { type: 'boolean', default: false },
      version: { type: 'boolean', default: false },
    },
  })

  if (values.help) {
    console.log(HELP)
    process.exit(0)
  }

  if (values.version) {
    console.log(version)
    process.exit(0)
  }

  setSdfChecks(sdfChecksFromEnv(process.env.PASCAL_SDF_CHECKS))
  const store = await createSceneStore()
  const workspaceItems = new WorkspaceItems(resolveDefaultDatabasePath())
  const sceneJson = values.scene ? readFileSync(values.scene, 'utf8') : undefined
  // view_scene needs a browser to draw with, so it is on only where the host names one.
  const chromium = chromiumFromEnv()
  const renderer = chromium ? createViewRenderer(chromium) : undefined
  // The editor's import jobs, on the same database; the editor receives the files and sweeps.
  const imports = {
    store: importStoreOpener({ env: process.env, sweepIntervalMs: 0 }),
    // A caller holding the HTTP bearer token is a token client, as with the Scene API token; over
    // stdio, or a loopback server without a token, it is the local operator, recorded as admin.
    principal:
      values.http && (values['auth-token'] ?? process.env.PASCAL_MCP_HTTP_TOKEN)
        ? ('scene-token' as const)
        : ('admin' as const),
  }
  const createServer = () => {
    const bridge = createSessionBridge(sceneJson)
    return createPascalMcpServer({
      bridge,
      store,
      captureArtifacts: workspaceItems.artifacts,
      workspaceItems,
      imports,
      catalog: workspaceItems.catalog(builtInCatalog),
      assetViews: workspaceItems.views(),
      instructions:
        'Search for "workspace" with search_assets to find uploads and saved objects. Use view_assets for upload pictures, place_items to place them and save_workspace_item to reuse a compiled floor object.',
      geometryScripts: localGeometryScripts(resolveDefaultDatabasePath()),
      ...(renderer
        ? {
            sceneViews: headlessSceneViews({
              renderer,
              scene: () => bridge.exportJSON(),
              maxPx: positiveInt(process.env.PASCAL_VIEW_MAX_PX) ?? DEFAULT_VIEW_MAX_PX,
            }),
          }
        : {}),
    })
  }

  if (values.http) {
    const portNum = Number.parseInt(values.port ?? '3917', 10)
    if (!Number.isFinite(portNum) || portNum < 0 || portNum > 65_535) {
      throw new Error(`invalid --port value: ${values.port}`)
    }
    const handle = await connectHttp(createServer, portNum, {
      host: values.host,
      authToken: values['auth-token'],
      allowedOrigins: values['cors-origin'],
      ...(process.env.PASCAL_INSTANCE_ID
        ? {
            health: {
              version: process.env.PASCAL_RUNTIME_VERSION ?? version,
              instanceId: process.env.PASCAL_INSTANCE_ID,
            },
          }
        : {}),
    })
    console.error(`[pascal-mcp] HTTP server listening on ${handle.host}:${handle.port}`)
    const shutdown = async () => {
      try {
        await handle.close()
        await renderer?.close()
      } finally {
        process.exit(0)
      }
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  } else {
    // --stdio is the default when no transport flag is passed.
    connectStdio(createServer)
    console.error('[pascal-mcp] stdio server running')
  }
}

main().catch((err) => {
  console.error('[pascal-mcp] fatal:', err instanceof Error ? (err.stack ?? err.message) : err)
  process.exit(1)
})
