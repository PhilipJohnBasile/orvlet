import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  ENGINE_SCENE3D_ID_PATTERN,
  ENGINE_SCENE3D_MAX_GLB_BYTES,
  engineScene3dRequestSchema,
  type EngineScene3dEntry,
  type EngineScene3dResult,
} from "@orvlet/shared";
import type { OrvletEngineMediaService } from "@orvlet/services/node";

/**
 * The 3D panel's operations (specs/orvlet-engine-row567-3d-generation.md, "3D panel"): generation
 * through the engine with `response_format: url`, so the engine writes the GLB into its own
 * `scenes3d` folder, and that folder's gallery. Only file names of the engine's own pattern are
 * accepted, resolved inside the folder, plain files only; the renderer never sees the engine's token.
 */

const MAX_LISTED = 500;

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}

/** The scene's path inside the folder, or undefined for anything that is not an engine scene name. */
export function resolveEngineScenePath(folder: string, id: unknown): string | undefined {
  if (typeof id !== "string" || !ENGINE_SCENE3D_ID_PATTERN.test(id)) return undefined;
  return join(folder, id);
}

async function checkedScene(folder: string, id: string): Promise<{ path: string; size: number; mtimeMs: number }> {
  const path = resolveEngineScenePath(folder, id);
  if (!path) throw new Error("That is not a scene from the Orvlet Engine's 3D folder.");
  const dir = await lstat(folder);
  const file = await lstat(path);
  if (!dir.isDirectory() || !file.isFile() || file.size > ENGINE_SCENE3D_MAX_GLB_BYTES) {
    throw new Error("That scene is not a plain file in the Orvlet Engine's 3D folder.");
  }
  return { path, size: file.size, mtimeMs: file.mtimeMs };
}

export async function listEngineScenes(
  folder: string,
  known: ReadonlyMap<string, Partial<EngineScene3dEntry>>,
): Promise<EngineScene3dEntry[]> {
  let names: string[];
  try {
    if (!(await lstat(folder)).isDirectory()) return [];
    names = await readdir(folder);
  } catch {
    return [];
  }
  const entries: EngineScene3dEntry[] = [];
  for (const id of names.filter((name) => ENGINE_SCENE3D_ID_PATTERN.test(name)).sort().reverse().slice(0, MAX_LISTED)) {
    const info = await checkedScene(folder, id).catch(() => undefined);
    if (!info) continue;
    entries.push({ ...known.get(id), id, bytes: info.size, createdAt: info.mtimeMs });
  }
  return entries.sort((a, b) => b.createdAt - a.createdAt);
}

/** Handles one 3D panel request; `senderId` keys the per-window generation slot. */
export function createEngineScenes3dHandler(
  media: Pick<OrvletEngineMediaService, "scene3dModels" | "generateScene3d">,
  scenesDirectory: () => string,
  reveal: (path: string) => void,
) {
  // Generation settings of scenes made in this Main's lifetime (the engine writes only the GLB).
  const known = new Map<string, Partial<EngineScene3dEntry>>();
  // One generation per window at a time; a second is refused, never queued.
  const RUNNING = new Set<number>();
  return async (senderId: number, payload: unknown, signal?: AbortSignal): Promise<EngineScene3dResult> => {
    const parsed = engineScene3dRequestSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, message: "The 3D panel sent an invalid request." };
    const request = parsed.data;
    const folder = scenesDirectory();
    try {
      switch (request.action) {
        case "models":
          return { ok: true, action: "models", models: await media.scene3dModels(signal ? { signal } : undefined) };
        case "generate": {
          if (RUNNING.has(senderId)) return { ok: false, message: "A 3D scene is already being generated in this window." };
          RUNNING.add(senderId);
          try {
            const result = await media.generateScene3d({ model: request.model, prompt: request.prompt, ...(signal ? { signal } : {}) });
            const info = await checkedScene(folder, result.fileName).catch(() => undefined);
            if (!info) return { ok: false, message: "The Orvlet Engine did not save the scene in its 3D folder." };
            const details = { model: result.model, prompt: request.prompt, ...(result.seconds !== null ? { seconds: result.seconds } : {}) };
            known.set(result.fileName, details);
            return { ok: true, action: "generate", scene: { ...details, id: result.fileName, bytes: info.size, createdAt: info.mtimeMs } };
          } finally {
            RUNNING.delete(senderId);
          }
        }
        case "list":
          return { ok: true, action: "list", scenes: await listEngineScenes(folder, known) };
        case "read": {
          const info = await checkedScene(folder, request.id);
          const bytes = await readFile(info.path);
          if (bytes.length > ENGINE_SCENE3D_MAX_GLB_BYTES) return { ok: false, message: "That scene is too large to show." };
          return { ok: true, action: "read", id: request.id, glbBase64: bytes.toString("base64") };
        }
        case "reveal": {
          const info = await checkedScene(folder, request.id);
          reveal(info.path);
          return { ok: true, action: "reveal" };
        }
      }
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  };
}

