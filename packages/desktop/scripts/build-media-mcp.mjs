#!/usr/bin/env node

// Bundles the ffmpeg media-edit MCP server (scripts/media-mcp/server.mjs, specs/media-edit-mcp.md)
// into one self-contained file under resources/media-mcp/, so the packaged app can run it with its
// own Node runtime and no node_modules. ffmpeg and ffprobe are NOT bundled: the server uses the
// ones installed on the user's Mac. No network access.

import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(desktopRoot, "..", "..");
// ORVLET_MEDIA_MCP_OUT redirects the output (tests); the default is the folder electron-builder packages.
const outputDir = process.env.ORVLET_MEDIA_MCP_OUT ? resolve(process.env.ORVLET_MEDIA_MCP_OUT) : join(desktopRoot, "resources", "media-mcp");
const outputFile = join(outputDir, "server.mjs");

async function main() {
  // esbuild is a dependency of packages/services; resolve it from there.
  const esbuild = createRequire(join(repoRoot, "packages", "services", "package.json"))("esbuild");
  await mkdir(outputDir, { recursive: true });
  await esbuild.build({
    entryPoints: [join(repoRoot, "scripts", "media-mcp", "server.mjs")],
    outfile: outputFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    legalComments: "eof",
    logLevel: "warning",
    // Bundled CommonJS dependencies of the MCP SDK call require() at run time.
    banner: { js: 'import { createRequire as __orvletCreateRequire } from "node:module"; const require = __orvletCreateRequire(import.meta.url);' },
  });
  await copyFile(join(repoRoot, "specs", "media-edit-mcp.md"), join(outputDir, "README.md"));
  const { size } = await stat(outputFile);
  const head = (await readFile(outputFile, "utf8")).slice(0, 80);
  console.log(`[media-mcp] bundled ${outputFile} (${size} bytes) ${head.length > 0 ? "ok" : "empty"}`);
}

main().catch((error) => {
  console.error("[media-mcp] bundle failed:", error);
  process.exitCode = 1;
});
