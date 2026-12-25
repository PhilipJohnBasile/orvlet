// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Node-only media tool routes (specs/media-tool-routes.md): the route file, local tool runs and
// runner tool jobs over SSH, shared by the Local Host and the CLI. Renderer bundles must not import
// this subpath; they use `@orvlet/shared/media-tool-routes`.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseMediaToolRoutes, type MediaToolRoutesFile } from "../../media-tool-routes.js";

export * from "./localTool.js";
export * from "./outputs.js";
export * from "./runnerTool.js";

/** `~/.orvlet/media-routes/v1/routes.json` (HOME wins, like the CLI and the Host data root). */
export function mediaToolRoutesPath(env: NodeJS.ProcessEnv = process.env, dataRoot?: string): string {
  return join(dataRoot ?? join(env.HOME?.trim() || homedir(), ".orvlet"), "media-routes", "v1", "routes.json");
}

/** Reads the route file on every call. No file is no routes; a bad file is a problem and no routes. */
export async function loadMediaToolRoutes(path: string): Promise<{ file: MediaToolRoutesFile; problem?: string }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: { schema: 1, routes: [], hybrids: [] } };
    return { file: { schema: 1, routes: [], hybrids: [] }, problem: `The media route file ${path} could not be read: ${(error as Error).message}` };
  }
  const parsed = parseMediaToolRoutes(text);
  if (parsed.problem !== undefined) return { file: { schema: 1, routes: [], hybrids: [] }, problem: `${parsed.problem} (${path}; it was not changed)` };
  return { file: parsed.file };
}
