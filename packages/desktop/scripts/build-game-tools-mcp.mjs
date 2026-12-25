#!/usr/bin/env node

// Bundles the game tools MCP server (scripts/game-tools-mcp/server.mjs, specs/game-engine-mode.md, "Game tools for
// the agent") into one self-contained file under resources/game-tools-mcp/, so the packaged app can run it with its
// own Node runtime and no node_modules. Compilers, assemblers and libmgba are NOT bundled: the server uses the ones
// installed on the user's Mac. No network access.

import { copyFile, mkdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(desktopRoot, "..", "..");
// ORVLET_GAME_TOOLS_MCP_OUT redirects the output (tests); the default is the folder electron-builder packages.
const outputDir = process.env.ORVLET_GAME_TOOLS_MCP_OUT ? resolve(process.env.ORVLET_GAME_TOOLS_MCP_OUT) : join(desktopRoot, "resources", "game-tools-mcp");
const outputFile = join(outputDir, "server.mjs");

async function main() {
  // esbuild is a dependency of packages/services; resolve it from there.
  const esbuild = createRequire(join(repoRoot, "packages", "services", "package.json"))("esbuild");
  await mkdir(outputDir, { recursive: true });
  await esbuild.build({
    entryPoints: [join(repoRoot, "scripts", "game-tools-mcp", "server.mjs")],
    outfile: outputFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    legalComments: "eof",
    logLevel: "warning",
    banner: { js: 'import { createRequire as __orvletCreateRequire } from "node:module"; const require = __orvletCreateRequire(import.meta.url);' },
  });
  await copyFile(join(repoRoot, "specs", "game-engine-mode.md"), join(outputDir, "README.md"));
  const { size } = await stat(outputFile);
  console.log(`[game-tools-mcp] bundled ${outputFile} (${size} bytes)`);
}

main().catch((error) => {
  console.error("[game-tools-mcp] bundle failed:", error);
  process.exitCode = 1;
});
