import { readFile, rename } from "node:fs/promises";
import { z } from "zod";
import {
  LIVE_ARTIFACT_CAPABILITIES,
  LIVE_ARTIFACT_LIMITS,
  LIVE_ARTIFACT_TOOL_NAME_PATTERN,
  isLiveArtifactStateKey,
  liveArtifactJsonSize,
  type LiveArtifactCapability,
  type LiveArtifactRecord,
  type LiveArtifactStateOperation,
  type LiveArtifactStateResult,
} from "@orvlet/shared/live-artifacts";
import { writeJsonAtomically, type StoredBytesDecoder, type StoredBytesEncoder } from "./artifactIndex.js";

/**
 * Per-artifact live data on the owning host (specs/live-artifacts.md): the user's decisions, the
 * per-artifact tool rules, the model budget and the key/value state. Validated on every read.
 */

const liveFileSchema = z
  .object({
    version: z.literal(1),
    decisions: z
      .object({
        state: z.enum(["allowed", "denied"]).optional(),
        model: z.enum(["allowed", "denied"]).optional(),
        tools: z.enum(["allowed", "denied"]).optional(),
        /** Save files the page generated through the save dialog (row 1861). */
        downloads: z.enum(["allowed", "denied"]).optional(),
      })
      .strict(),
    alwaysAllowTools: z.array(z.string().regex(LIVE_ARTIFACT_TOOL_NAME_PATTERN)).max(LIVE_ARTIFACT_LIMITS.maxTools),
    /** The tools named in the prompt the user allowed (absent in files written before it existed). */
    toolsConsented: z
      .array(z.string().regex(LIVE_ARTIFACT_TOOL_NAME_PATTERN))
      .max(LIVE_ARTIFACT_LIMITS.maxTools)
      .optional(),
    modelBudget: z
      .object({
        limitTokens: z.number().int().positive(),
        usedTokens: z.number().int().nonnegative(),
      })
      .strict(),
    state: z.record(z.string().refine(isLiveArtifactStateKey), z.unknown()),
  })
  .strict();

export type LiveArtifactFile = z.infer<typeof liveFileSchema>;

export function emptyLiveArtifactFile(): LiveArtifactFile {
  return {
    version: 1,
    decisions: {},
    alwaysAllowTools: [],
    modelBudget: { limitTokens: LIVE_ARTIFACT_LIMITS.modelBudgetTokens, usedTokens: 0 },
    state: {},
  };
}

/** A file that cannot be opened (encrypted without its key) throws before parsing and is never set aside. */
export async function readLiveArtifactFile(
  path: string,
  onCorrupt: (message: string) => void,
  decode: StoredBytesDecoder,
): Promise<LiveArtifactFile> {
  let stored: Buffer;
  try {
    stored = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyLiveArtifactFile();
    throw error;
  }
  const text = (await decode(stored)).toString("utf8");
  try {
    return liveFileSchema.parse(JSON.parse(text));
  } catch (error) {
    const aside = `${path}.corrupt-${Date.now()}`;
    await rename(path, aside);
    onCorrupt(
      `Live artifact data was unreadable and was moved to ${aside}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return emptyLiveArtifactFile();
  }
}

export async function writeLiveArtifactFile(
  path: string,
  file: LiveArtifactFile,
  encode: StoredBytesEncoder,
): Promise<void> {
  await writeJsonAtomically(path, file, encode);
}

export function summarizeLiveArtifact(file: LiveArtifactFile): LiveArtifactRecord {
  return {
    decisions: { ...file.decisions },
    alwaysAllowTools: [...file.alwaysAllowTools],
    ...(file.toolsConsented ? { toolsConsented: [...file.toolsConsented] } : {}),
    modelBudget: { ...file.modelBudget },
    stateBytes: liveArtifactJsonSize(file.state) ?? 0,
    stateKeyCount: Object.keys(file.state).length,
  };
}

export function isLiveArtifactCapability(value: unknown): value is LiveArtifactCapability {
  return typeof value === "string" && (LIVE_ARTIFACT_CAPABILITIES as readonly string[]).includes(value);
}

/**
 * Applies the user's decision for one capability to `file` in place; null returns it to "not
 * decided". "Allowed" for `tools` records the tools named in the prompt the user answered
 * (specs/live-artifacts.md, "Consent"); any other answer forgets them.
 */
export function applyLiveArtifactDecision(
  file: LiveArtifactFile,
  capability: unknown,
  decision: unknown,
  tools: unknown,
): void {
  if (!isLiveArtifactCapability(capability)) throw new Error("Unknown live artifact capability");
  if (decision !== "allowed" && decision !== "denied" && decision !== null) {
    throw new Error("Invalid live artifact decision");
  }
  if (
    tools !== undefined &&
    (!Array.isArray(tools) ||
      tools.length > LIVE_ARTIFACT_LIMITS.maxTools ||
      !tools.every((name) => typeof name === "string" && LIVE_ARTIFACT_TOOL_NAME_PATTERN.test(name)))
  ) {
    throw new Error("Invalid tool names");
  }
  if (decision === null) delete file.decisions[capability];
  else file.decisions[capability] = decision;
  if (capability !== "tools") return;
  if (decision === "allowed") file.toolsConsented = [...new Set((tools as string[] | undefined) ?? [])];
  else delete file.toolsConsented;
}

const isStateKey = isLiveArtifactStateKey;

/** Applies one state operation to `file` in place; a refused write leaves it unchanged. */
export function applyLiveArtifactStateOperation(
  file: LiveArtifactFile,
  operation: LiveArtifactStateOperation,
): LiveArtifactStateResult {
  const bytesUsed = () => liveArtifactJsonSize(file.state) ?? 0;
  switch (operation?.kind) {
    case "keys":
      return { ok: true, keys: Object.keys(file.state).sort(), bytesUsed: bytesUsed(), changed: false };
    case "get": {
      if (!isStateKey(operation.key)) return { ok: false, reason: "Invalid state key", bytesUsed: bytesUsed() };
      const value = Object.hasOwn(file.state, operation.key) ? file.state[operation.key] : null;
      return { ok: true, value: value ?? null, bytesUsed: bytesUsed(), changed: false };
    }
    case "delete": {
      if (!isStateKey(operation.key)) return { ok: false, reason: "Invalid state key", bytesUsed: bytesUsed() };
      const existed = Object.hasOwn(file.state, operation.key);
      if (existed) delete file.state[operation.key];
      return { ok: true, bytesUsed: bytesUsed(), changed: existed };
    }
    case "set": {
      if (!isStateKey(operation.key)) return { ok: false, reason: "Invalid state key", bytesUsed: bytesUsed() };
      const valueSize = liveArtifactJsonSize(operation.value);
      if (valueSize === null || operation.value === undefined) {
        return { ok: false, reason: "The value is not JSON", bytesUsed: bytesUsed() };
      }
      if (valueSize > LIVE_ARTIFACT_LIMITS.stateValueMaxBytes) {
        return { ok: false, reason: "The value is larger than 32 KiB", bytesUsed: bytesUsed() };
      }
      const next = { ...file.state, [operation.key]: JSON.parse(JSON.stringify(operation.value)) as unknown };
      if (Object.keys(next).length > LIVE_ARTIFACT_LIMITS.stateMaxKeys) {
        return { ok: false, reason: "The page already stores 256 keys", bytesUsed: bytesUsed() };
      }
      const total = liveArtifactJsonSize(next) ?? Number.POSITIVE_INFINITY;
      if (total > LIVE_ARTIFACT_LIMITS.stateMaxBytes) {
        return { ok: false, reason: "The page's data would be larger than 128 KiB", bytesUsed: bytesUsed() };
      }
      file.state = next;
      return { ok: true, bytesUsed: total, changed: true };
    }
    default:
      return { ok: false, reason: "Unknown state operation", bytesUsed: bytesUsed() };
  }
}
