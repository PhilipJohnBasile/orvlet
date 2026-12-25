// Client of the native image helper (packages/desktop/native/image; specs/native-image-helper-row2835.md).
// One process per request: JSON on stdin, one JSON line on stdout. Every answer is validated at runtime; callers
// treat any failure as "helper unavailable" and fall back to jimp.
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";

export const IMAGE_HELPER_PATH_ENV = "ORVLET_IMAGE_HELPER_PATH";
const HELPER_TIMEOUT_MS = 60_000;
const MAX_ANSWER_BYTES = 256 * 1024 * 1024;

export type NativeImageAnswer = {
  data: Buffer;
  mediaType: string;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  originalSizeBytes: number;
  transformedSizeBytes: number;
  resized: boolean;
  compressed: boolean;
  strategy: string;
};

export class NativeImageHelperError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "NativeImageHelperError";
  }
}

/** The helper binary named by the environment, only on macOS and only when it is executable. */
export function resolveImageHelperPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | undefined {
  if (platform !== "darwin") return undefined;
  const path = env[IMAGE_HELPER_PATH_ENV]?.trim();
  if (!path) return undefined;
  try {
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const positiveInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;
const nonNegativeInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Validates one helper answer line; throws NativeImageHelperError for an error answer or a malformed one. */
export function parseHelperAnswer(line: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new NativeImageHelperError("The image helper answered with invalid JSON", "malformed");
  }
  if (!isRecord(parsed) || typeof parsed.ok !== "boolean") {
    throw new NativeImageHelperError("The image helper answer has no ok flag", "malformed");
  }
  if (!parsed.ok) {
    const code = typeof parsed.code === "string" ? parsed.code : "processing_failed";
    const message = typeof parsed.error === "string" ? parsed.error : "The image helper failed";
    throw new NativeImageHelperError(message, code);
  }
  return parsed;
}

export function parseImageAnswer(line: string): NativeImageAnswer {
  const answer = parseHelperAnswer(line);
  const malformed = () => new NativeImageHelperError("The image helper answer is malformed", "malformed");
  if (typeof answer.data !== "string" || typeof answer.mediaType !== "string") throw malformed();
  const { width, height, originalWidth, originalHeight, originalSizeBytes, transformedSizeBytes } = answer;
  if (!positiveInt(width) || !positiveInt(height) || !positiveInt(originalWidth) || !positiveInt(originalHeight)) throw malformed();
  if (!nonNegativeInt(originalSizeBytes) || !nonNegativeInt(transformedSizeBytes)) throw malformed();
  if (typeof answer.resized !== "boolean" || typeof answer.compressed !== "boolean" || typeof answer.strategy !== "string") throw malformed();
  const data = Buffer.from(answer.data, "base64");
  if (data.byteLength === 0 || data.byteLength !== transformedSizeBytes) throw malformed();
  return {
    data,
    mediaType: answer.mediaType,
    width,
    height,
    originalWidth,
    originalHeight,
    originalSizeBytes,
    transformedSizeBytes,
    resized: answer.resized,
    compressed: answer.compressed,
    strategy: answer.strategy,
  };
}

export function runImageHelper(
  helperPath: string,
  request: Record<string, unknown>,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("Image resize was cancelled"));
      return;
    }
    const child = spawn(helperPath, [], { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error: Error | undefined, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) {
        child.kill();
        reject(error);
      } else resolve(value ?? "");
    };
    const onAbort = () => finish(new Error("Image resize was cancelled"));
    const timer = setTimeout(() => finish(new NativeImageHelperError("The image helper timed out", "timeout")), options.timeoutMs ?? HELPER_TIMEOUT_MS);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => finish(new NativeImageHelperError(`The image helper could not start: ${error.message}`, "unavailable")));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_ANSWER_BYTES) finish(new NativeImageHelperError("The image helper answer is too large", "malformed"));
      else chunks.push(chunk);
    });
    child.on("close", (code) => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text) finish(undefined, text.split("\n").at(-1));
      else finish(new NativeImageHelperError(`The image helper exited with code ${code} and no answer`, "unavailable"));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(request));
  });
}

/** PNG width and height from the IHDR chunk, or undefined when the bytes are not a PNG. */
export function readPngSize(data: Uint8Array): { width: number; height: number } | undefined {
  if (data.byteLength < 24) return undefined;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (signature.some((byte, index) => data[index] !== byte)) return undefined;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/**
 * Background removal with Vision. Returns undefined when the helper is unavailable, found no foreground or
 * returned something that is not a PNG of the input's size, so the caller can use the jimp path.
 */
export async function removeBackgroundWithHelper(
  png: Uint8Array,
  helperPath: string | undefined,
  options: { signal?: AbortSignal } = {},
): Promise<Uint8Array | undefined> {
  if (!helperPath) return undefined;
  const inputSize = readPngSize(png);
  if (!inputSize) return undefined;
  try {
    const line = await runImageHelper(helperPath, { op: "removeBackground", data: Buffer.from(png).toString("base64") }, options);
    const answer = parseHelperAnswer(line);
    if (typeof answer.data !== "string") return undefined;
    const output = new Uint8Array(Buffer.from(answer.data, "base64"));
    const outputSize = readPngSize(output);
    if (!outputSize || outputSize.width !== inputSize.width || outputSize.height !== inputSize.height) return undefined;
    return output;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return undefined;
  }
}
