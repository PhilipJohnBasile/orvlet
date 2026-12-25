#!/usr/bin/env node
// Entry of the bundled game tools MCP server (specs/game-engine-mode.md, "Game tools for the agent"). The desktop
// build bundles this file with its TypeScript imports into resources/game-tools-mcp/server.mjs.
import { runGameToolsServer } from "../../packages/services/src/game-studio/gameToolsMain.ts";

runGameToolsServer().then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(`[game-tools] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
