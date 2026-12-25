// SPDX-License-Identifier: Apache-2.0
// macOS native `orvlet-image` helper bridge for Display P3-preserving attachment downscaling
// (specs/composer-chat-ui-rows-3131-3208.md, row 3306). Zero `electron` imports and zero sync I/O
// so Main and pure-CPU Node tests share one verified implementation.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { extname } from "node:path";
import { IMAGE_HELPER_PATH_ENV } from "@orvlet/shared";

const NATIVE_HELPER_MAX_SOURCE_BYTES = 256 * 1024 * 1024;
const NATIVE_HELPER_MAX_DIMENSION = 4_096;
const NATIVE_HELPER_TIMEOUT_MS = 60_000;

export interface NativeImagePrepareDependencies {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /** Default candidate path from Main (e.g. `imageHelperCandidatePath()`). */
  readonly candidateHelperPath?: string | null;
  readonly resolveHelperPath?: () => Promise<string | null>;
  readonly runNativeHelper?: (
    helperPath: string,
    payload: Record<string, unknown>,
  ) => Promise<string>;
}

export type NativePreparedMediaType = "image/jpeg" | "image/png";

export interface ParsedNativePrepareAnswer {
  readonly data: Buffer;
  readonly mediaType: NativePreparedMediaType;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly resized: boolean;
}

export function detectNativeRasterMediaType(
  data: Buffer,
  sourcePath: string,
): NativePreparedMediaType | null {
  if (
    data.byteLength >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    return "image/png";
  }
  if (data.byteLength >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  const ext = extname(sourcePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return null;
}

export function extensionForMediaType(mediaType: NativePreparedMediaType): ".png" | ".jpg" {
  return mediaType === "image/png" ? ".png" : ".jpg";
}

export async function resolveExecutableImageHelperPath(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  candidateHelperPath?: string | null,
): Promise<string | null> {
  if (platform !== "darwin") return null;
  const envPath = env[IMAGE_HELPER_PATH_ENV]?.trim();
  const candidates = [envPath || null, candidateHelperPath ?? null].filter(
    (item): item is string => Boolean(item),
  );
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try next candidate or fall back cleanly to Electron nativeImage.
    }
  }
  return null;
}

export function spawnNativeImageHelper(
  helperPath: string,
  payload: Record<string, unknown>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(helperPath, [], { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const finish = (error: Error | undefined, line?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        child.kill();
        reject(error);
      } else {
        resolve(line ?? "");
      }
    };
    const timer = setTimeout(
      () => finish(new Error("orvlet-image helper timed out")),
      NATIVE_HELPER_TIMEOUT_MS,
    );
    child.on("error", (error) => finish(error));
    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > NATIVE_HELPER_MAX_SOURCE_BYTES) {
        finish(new Error("orvlet-image helper output exceeded limit"));
      } else {
        chunks.push(chunk);
      }
    });
    child.on("close", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) finish(new Error("orvlet-image helper returned no output"));
      else finish(undefined, text.split("\n").at(-1));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(payload));
  });
}

export function parseNativePrepareAnswer(
  line: string,
  maxBytes: number,
): ParsedNativePrepareAnswer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.ok !== true || typeof record.data !== "string") {
    return null;
  }
  const mediaType: NativePreparedMediaType | null =
    record.mediaType === "image/png" || record.mediaType === "image/jpeg" ? record.mediaType : null;
  if (!mediaType) {
    return null;
  }
  const positiveInt = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value > 0;
  if (
    !positiveInt(record.width) ||
    !positiveInt(record.height) ||
    !positiveInt(record.originalWidth) ||
    !positiveInt(record.originalHeight) ||
    typeof record.transformedSizeBytes !== "number" ||
    typeof record.resized !== "boolean"
  ) {
    return null;
  }
  const data = Buffer.from(record.data, "base64");
  if (
    data.byteLength === 0 ||
    data.byteLength !== record.transformedSizeBytes ||
    data.byteLength > maxBytes
  ) {
    return null;
  }
  return {
    data,
    mediaType,
    width: record.width,
    height: record.height,
    originalWidth: record.originalWidth,
    originalHeight: record.originalHeight,
    resized: record.resized,
  };
}

/**
 * Attempts Display P3-preserving downscaling via macOS `orvlet-image` (`Raster.swift`).
 * Returns `null` whenever the helper is unavailable, unsupported, or fails so the caller falls
 * back to Electron `nativeImage` + `sips` without losing compatibility.
 */
export async function tryPrepareWithDisplayP3NativeHelper(params: {
  readonly sourcePath: string;
  readonly fileSize: number;
  readonly maxBytes: number;
  readonly forceJpeg: boolean;
  readonly deps?: NativeImagePrepareDependencies;
}): Promise<ParsedNativePrepareAnswer | null> {
  if (params.forceJpeg || params.fileSize > NATIVE_HELPER_MAX_SOURCE_BYTES) return null;
  const deps = params.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const helperPath = deps.resolveHelperPath
    ? await deps.resolveHelperPath()
    : await resolveExecutableImageHelperPath(platform, env, deps.candidateHelperPath);
  if (!helperPath) return null;

  const rawBytes = await readFile(params.sourcePath);
  const mediaType = detectNativeRasterMediaType(rawBytes, params.sourcePath);
  if (!mediaType) return null;

  const maxBase64Bytes = Math.ceil(params.maxBytes / 3) * 4;
  const runHelper = deps.runNativeHelper ?? spawnNativeImageHelper;
  try {
    const line = await runHelper(helperPath, {
      op: "prepare",
      data: rawBytes.toString("base64"),
      mediaType,
      maxDimension: NATIVE_HELPER_MAX_DIMENSION,
      maxBase64Bytes,
      maxRawBytes: params.maxBytes,
    });
    return parseNativePrepareAnswer(line, params.maxBytes);
  } catch {
    return null;
  }
}
