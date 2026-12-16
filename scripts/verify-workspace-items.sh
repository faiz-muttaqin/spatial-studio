#!/usr/bin/env bash
set -euo pipefail

# Fast, focused checks for the editor and MCP shared item library.
cd "$(dirname "$0")/.."

bun run check apps/editor/app/api/workspace-items/route.ts apps/editor/components/workspace-items.tsx apps/editor/lib/import-item.ts apps/editor/next.config.ts packages/core/src/lib/workspace-glb.ts packages/mcp/src/storage/workspace-items.ts packages/mcp/src/storage/workspace-items.test.ts packages/mcp/src/tools/save-workspace-item.ts
bun run i18n:check
bun test packages/mcp/src/storage/workspace-items.test.ts packages/mcp/src/tools/view-assets.test.ts packages/core/src/agent-tools/contracts-purity.test.ts packages/mcp/src/resources/resources.test.ts
bun run --cwd packages/mcp build
bun run --cwd apps/editor check-types
