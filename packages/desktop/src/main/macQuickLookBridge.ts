/**
 * Pure-CPU, async-only Main process bridge to `orvlet-mac-kit quicklook`
 * (specs/macos-native-helper-consolidation.md). Zero synchronous I/O; Electron-free.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";

export const QUICKLOOK_ALLOWED_EXTENSIONS = Object.freeze([
  ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".pages", ".numbers", ".key", ".pdf",
] as const);

const ALLOWED_EXTENSIONS = new Set<string>(QUICKLOOK_ALLOWED_EXTENSIONS);

export const QUICKLOOK_MIN_SIZE = 64;
export const QUICKLOOK_MAX_SIZE = 2048;
export const QUICKLOOK_DEFAULT_SIZE = 512;
export const QUICKLOOK_MIN_SCALE = 1;
export const QUICKLOOK_MAX_SCALE = 3;
export const QUICKLOOK_DEFAULT_SCALE = 2;
export const QUICKLOOK_DEFAULT_TIMEOUT_MS = 10_000;
export const QUICKLOOK_MIN_TIMEOUT_MS = 500;
export const QUICKLOOK_MAX_TIMEOUT_MS = 30_000;
export const QUICKLOOK_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const QUICKLOOK_THUMBNAIL_MIN_EDGE_PX = 64;
export const QUICKLOOK_THUMBNAIL_MAX_EDGE_PX = 512;
export const QUICKLOOK_THUMBNAIL_DEFAULT_EDGE_PX = 256;
export const QUICKLOOK_THUMBNAIL_MAX_PNG_BYTES = 2 * 1024 * 1024;

const BASE64_PATTERN = /^[A-Za-z0-9+/=]+$/u;

export type MacQuickLookErrorCode =
  | "unsupported-platform"
  | "invalid-path"
  | "disallowed-extension"
  | "path-outside-root"
  | "not-regular-file"
  | "invalid-dimensions"
  | "invalid-output-path"
  | "helper-unavailable"
  | "timeout"
  | "invalid-response"
  | "generation-failed";

export class MacQuickLookError extends Error {
  constructor(readonly code: MacQuickLookErrorCode, message: string) {
    super(message);
    this.name = "MacQuickLookError";
  }
}

export interface QuickLookExecutionOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type QuickLookExecutor = (
  helperPath: string,
  args: readonly string[],
  options: { timeoutMs: number; maxBufferBytes: number },
) => Promise<QuickLookExecutionOutput>;

export interface MacQuickLookRequest {
  filePath: string;
  withinRoot?: string;
  size?: number;
  scale?: number;
  outputPath?: string;
  timeoutMs?: number;
}

export interface MacQuickLookResult {
  width: number;
  height: number;
  bytes: number;
  mimeType: "image/png";
  qosClass: "utility";
  outputPath?: string;
  pngBase64?: string;
}

export interface MacQuickLookBridgeOptions {
  platform?: NodeJS.Platform;
  helperPath: string | null;
  executor?: QuickLookExecutor;
}

export function defaultMacKitHelperPath(resourcesDir: string): string {
  return join(resourcesDir, "mac-kit", "orvlet-mac-kit");
}

export function isAllowedQuickLookExtension(filePath: string): boolean {
  return ALLOWED_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function hasUnsafePathSegments(rawPath: string): boolean {
  return !rawPath || rawPath.includes("\0") || !isAbsolute(rawPath) || rawPath.split(/[\\/]+/u).includes("..");
}

function defaultExecutor(
  helperPath: string,
  args: readonly string[],
  options: { timeoutMs: number; maxBufferBytes: number },
): Promise<QuickLookExecutionOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      helperPath,
      [...args],
      { encoding: "utf8", timeout: options.timeoutMs, maxBuffer: options.maxBufferBytes, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 });
        const err = error as NodeJS.ErrnoException & { killed?: boolean; code?: string | number };
        if (err.killed || err.code === "ETIMEDOUT") {
          return reject(new MacQuickLookError("timeout", "Quick Look helper timed out."));
        }
        if (typeof err.code === "number") {
          return resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode: err.code });
        }
        reject(new MacQuickLookError("helper-unavailable", `Quick Look helper failed to start: ${err.message}`));
      },
    );
  });
}

async function resolveValidatedInputFile(filePath: string, withinRoot?: string): Promise<string> {
  if (hasUnsafePathSegments(filePath)) {
    throw new MacQuickLookError("invalid-path", "File path must be absolute and free of traversal segments.");
  }
  if (!isAllowedQuickLookExtension(filePath)) {
    throw new MacQuickLookError("disallowed-extension", `Unsupported Quick Look extension: ${extname(filePath) || "(none)"}`);
  }
  const canonicalPath = await realpath(filePath).catch(() => {
    throw new MacQuickLookError("not-regular-file", "Target file could not be resolved.");
  });
  if (!isAllowedQuickLookExtension(canonicalPath)) {
    throw new MacQuickLookError("disallowed-extension", "Resolved target extension is not in the Quick Look allowlist.");
  }
  const info = await lstat(canonicalPath).catch(() => {
    throw new MacQuickLookError("not-regular-file", "Target file metadata could not be read.");
  });
  if (!info.isFile()) {
    throw new MacQuickLookError("not-regular-file", "Target path must resolve to a regular file.");
  }
  if (withinRoot !== undefined) {
    if (hasUnsafePathSegments(withinRoot)) {
      throw new MacQuickLookError("invalid-path", "Confinement root must be absolute and free of traversal segments.");
    }
    const canonicalRoot = await realpath(withinRoot).catch(() => {
      throw new MacQuickLookError("path-outside-root", "Confinement root could not be resolved.");
    });
    const rel = relative(canonicalRoot, canonicalPath);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new MacQuickLookError("path-outside-root", "Resolved file escapes the allowed workspace root.");
    }
  }
  return canonicalPath;
}

function parseHelperJson(stdout: string, exitCode: number): MacQuickLookResult {
  const line = stdout.split("\n").map((s) => s.trim()).find((s) => s.length > 0);
  if (!line) throw new MacQuickLookError("invalid-response", "Quick Look helper returned empty output.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new MacQuickLookError("invalid-response", "Quick Look helper returned malformed JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new MacQuickLookError("invalid-response", "Quick Look helper output must be a JSON object.");
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.ok !== true || exitCode !== 0) {
    const msg = typeof rec.message === "string" ? rec.message : "Quick Look preview generation failed.";
    throw new MacQuickLookError("generation-failed", msg);
  }
  const { width, height, bytes, mimeType, qosClass, outputPath, pngBase64 } = rec;
  if (
    typeof width !== "number" || typeof height !== "number" || typeof bytes !== "number" ||
    mimeType !== "image/png" || qosClass !== "utility" ||
    (typeof outputPath !== "string" && typeof pngBase64 !== "string")
  ) {
    throw new MacQuickLookError("invalid-response", "Quick Look helper returned an unexpected payload schema.");
  }
  return {
    width,
    height,
    bytes,
    mimeType: "image/png",
    qosClass: "utility",
    ...(typeof outputPath === "string" ? { outputPath } : {}),
    ...(typeof pngBase64 === "string" ? { pngBase64 } : {}),
  };
}

export function createMacQuickLookBridge(options: MacQuickLookBridgeOptions) {
  const platform = options.platform ?? process.platform;
  const execute = options.executor ?? defaultExecutor;

  return {
    async isAvailable(): Promise<boolean> {
      if (platform !== "darwin" || !options.helperPath) return false;
      if (options.executor) return true;
      return access(options.helperPath, constants.X_OK).then(() => true, () => false);
    },

    async renderPreview(request: MacQuickLookRequest): Promise<MacQuickLookResult> {
      if (platform !== "darwin") {
        throw new MacQuickLookError("unsupported-platform", "Quick Look previews are available on macOS only.");
      }
      if (!options.helperPath) {
        throw new MacQuickLookError("helper-unavailable", "orvlet-mac-kit helper path is not configured.");
      }
      const size = request.size ?? QUICKLOOK_DEFAULT_SIZE;
      const scale = request.scale ?? QUICKLOOK_DEFAULT_SCALE;
      if (!Number.isInteger(size) || size < QUICKLOOK_MIN_SIZE || size > QUICKLOOK_MAX_SIZE) {
        throw new MacQuickLookError("invalid-dimensions", `Size must be an integer in ${QUICKLOOK_MIN_SIZE}..${QUICKLOOK_MAX_SIZE}.`);
      }
      if (!Number.isFinite(scale) || scale < QUICKLOOK_MIN_SCALE || scale > QUICKLOOK_MAX_SCALE) {
        throw new MacQuickLookError("invalid-dimensions", `Scale must be finite in ${QUICKLOOK_MIN_SCALE}..${QUICKLOOK_MAX_SCALE}.`);
      }
      if (request.outputPath !== undefined && hasUnsafePathSegments(request.outputPath)) {
        throw new MacQuickLookError("invalid-output-path", "Output path must be absolute and free of traversal segments.");
      }

      const canonicalInput = await resolveValidatedInputFile(request.filePath, request.withinRoot);
      if (!options.executor) {
        await access(options.helperPath, constants.X_OK).catch(() => {
          throw new MacQuickLookError("helper-unavailable", "orvlet-mac-kit binary is missing or not executable.");
        });
      }

      const timeoutMs = Math.min(
        QUICKLOOK_MAX_TIMEOUT_MS,
        Math.max(QUICKLOOK_MIN_TIMEOUT_MS, Math.trunc(request.timeoutMs ?? QUICKLOOK_DEFAULT_TIMEOUT_MS)),
      );
      const args = [
        "quicklook", canonicalInput, "--size", String(size), "--scale", String(scale),
        ...(request.outputPath !== undefined ? ["--output", request.outputPath] : ["--base64"]),
      ];
      const output = await execute(options.helperPath, args, { timeoutMs, maxBufferBytes: QUICKLOOK_MAX_BUFFER_BYTES });
      return parseHelperJson(output.stdout, output.exitCode);
    },
  };
}

export type MacQuickLookBridge = ReturnType<typeof createMacQuickLookBridge>;

export interface LocalQuickLookThumbnailResponse {
  ok: boolean;
  dataUrl?: string;
  width?: number;
  height?: number;
  error?: string;
}

/**
 * Bounded IPC entrypoint for `PlatformChannels.GetLocalQuickLookThumbnail`
 * (specs/macos-native-helper-consolidation.md §5.2): validates request payload, clamps
 * `maxEdgePx` to `64..512`, enforces PNG byte cap, and returns either a PNG data URL or an
 * honest `{ ok: false, error }` fallback without throwing.
 */
export async function requestLocalQuickLookThumbnail(
  bridge: Pick<MacQuickLookBridge, "renderPreview">,
  rawPayload: unknown,
): Promise<LocalQuickLookThumbnailResponse> {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return { ok: false, error: "Invalid Quick Look thumbnail request." };
  }
  const record = rawPayload as { path?: unknown; maxEdgePx?: unknown };
  if (typeof record.path !== "string" || record.path.trim().length === 0) {
    return { ok: false, error: "A local file path is required." };
  }
  let size = QUICKLOOK_THUMBNAIL_DEFAULT_EDGE_PX;
  if (record.maxEdgePx !== undefined) {
    if (typeof record.maxEdgePx !== "number" || !Number.isFinite(record.maxEdgePx)) {
      return { ok: false, error: "Thumbnail size must be a finite number." };
    }
    size = Math.min(
      QUICKLOOK_THUMBNAIL_MAX_EDGE_PX,
      Math.max(QUICKLOOK_THUMBNAIL_MIN_EDGE_PX, Math.round(record.maxEdgePx)),
    );
  }

  try {
    const rendered = await bridge.renderPreview({
      filePath: record.path,
      size,
      scale: 1,
    });
    const pngBase64 = rendered.pngBase64?.trim();
    const maxEncodedLen = Math.ceil((QUICKLOOK_THUMBNAIL_MAX_PNG_BYTES * 4) / 3) + 16;
    if (
      !pngBase64 ||
      !BASE64_PATTERN.test(pngBase64) ||
      rendered.bytes <= 0 ||
      rendered.bytes > QUICKLOOK_THUMBNAIL_MAX_PNG_BYTES ||
      pngBase64.length > maxEncodedLen
    ) {
      return { ok: false, error: "Quick Look thumbnail exceeded allowed PNG bounds." };
    }
    return {
      ok: true,
      dataUrl: `data:image/png;base64,${pngBase64}`,
      width: rendered.width,
      height: rendered.height,
    };
  } catch (error) {
    if (error instanceof MacQuickLookError) {
      return { ok: false, error: error.message };
    }
    return { ok: false, error: "Quick Look thumbnail generation failed." };
  }
}
