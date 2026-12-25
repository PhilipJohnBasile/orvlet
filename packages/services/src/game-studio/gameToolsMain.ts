// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Entry of the bundled game tools server (specs/game-engine-mode.md, "Game tools for the agent"). The app lists it
// in Settings > MCP as a prefilled entry the user saves; the agent then starts it over stdio in the task's project
// folder and every call passes the normal tool approval. It serves only that folder and opens no network connection.
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createEmulatorTools, type GameToolsContext } from "./emulatorTools.js";
import { createEngineTools } from "./engineTools.js";
import { serveMcp } from "./mcpStdioServer.js";

export const GAME_TOOLS_SERVER_NAME = "orvlet-game-tools";

export async function runGameToolsServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const context: GameToolsContext = {
    root: await realpath(env.ORVLET_GAME_TOOLS_ROOT?.trim() || process.cwd()),
    cacheDir: env.ORVLET_GAME_TOOLS_CACHE?.trim() || join(homedir(), "Library", "Caches", "Orvlet", "game-tools"),
    env,
  };
  const emulator = createEmulatorTools(context);
  const engine = createEngineTools(context);
  await serveMcp({
    name: GAME_TOOLS_SERVER_NAME,
    version: "1.0.0",
    tools: [...emulator.tools, ...engine.tools],
    input: process.stdin,
    output: process.stdout,
    onClose: () => emulator.close(),
  });
}
