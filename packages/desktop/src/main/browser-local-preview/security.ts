import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, sep } from "node:path";

export const DEFAULT_PREVIEW_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export const PREVIEW_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".html": "text/html",
  ".htm": "text/html",
  ".xhtml": "application/xhtml+xml",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".map": "application/json",
  ".wasm": "application/wasm",
  ".xml": "application/xml",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".vtt": "text/vtt",
  ".yaml": "application/x-yaml",
  ".yml": "application/x-yaml",
  ".rtf": "text/rtf",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".apng": "image/apng",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".heic": "image/heic",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".weba": "audio/webm",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".gltf": "model/gltf+json",
  ".glb": "model/gltf-binary",
};

const BLOCKED_SECRET_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx",
  ".ovpn",
  ".ppk",
  ".asc",
  ".gpg",
]);

const BLOCKED_SECRET_FILENAMES = new Set([
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "authorized_keys",
  "known_hosts",
  "credentials",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "service-account.json",
  "keychain-db",
]);

const BLOCKED_SECRET_ANCESTOR_DIRS = new Set([
  ".ssh",
  ".git",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
]);

const HTML_MIME_TYPES = new Set(["text/html", "application/xhtml+xml"]);

// O_NONBLOCK prevents FIFOs from blocking the protocol handler; O_NOFOLLOW blocks symlink opens in the kernel.
export const PREVIEW_OPEN_FLAGS =
  constants.O_RDONLY |
  (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0) |
  (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

export interface BlockedPathCheck {
  blocked: boolean;
  reason?: string;
}

/**
 * Checks relative path segments inside an authorized preview directory against dotfile and
 * explicit secret blocklists (`/.env*`, `/.git/`, `/.ssh/`, `*.pem`, `*.key`, etc.).
 */
export function isBlockedPreviewPath(segments: readonly string[]): BlockedPathCheck {
  if (segments.length === 0) {
    return { blocked: true, reason: "empty_path" };
  }
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return { blocked: true, reason: "invalid_segment" };
    }
    if (segment.includes("\0") || /[\\/:]/u.test(segment)) {
      return { blocked: true, reason: "unsafe_separator" };
    }
    const lower = segment.toLowerCase();
    if (lower.startsWith(".")) {
      if (lower === ".env" || lower.startsWith(".env.")) {
        return { blocked: true, reason: "blocked_env_file" };
      }
      if (lower === ".git") {
        return { blocked: true, reason: "blocked_git_dir" };
      }
      if (lower === ".ssh") {
        return { blocked: true, reason: "blocked_ssh_dir" };
      }
      return { blocked: true, reason: "blocked_dotfile" };
    }
    const extension = extname(lower);
    if (BLOCKED_SECRET_EXTENSIONS.has(extension)) {
      return { blocked: true, reason: `blocked_secret_extension:${extension}` };
    }
    if (BLOCKED_SECRET_FILENAMES.has(lower)) {
      return { blocked: true, reason: `blocked_secret_file:${lower}` };
    }
  }
  return { blocked: false };
}

/** Rejects filesystem roots, hidden leaf directories, and well-known secret parent directories. */
export function isBlockedPreviewRootDirectory(canonicalRoot: string): BlockedPathCheck {
  if (!canonicalRoot || dirname(canonicalRoot) === canonicalRoot) {
    return { blocked: true, reason: "filesystem_root" };
  }
  const leaf = basename(canonicalRoot);
  if (!leaf || leaf.startsWith(".")) {
    return { blocked: true, reason: "hidden_root_directory" };
  }
  const parts = canonicalRoot.split(/[\\/]+/u).filter(Boolean);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (BLOCKED_SECRET_ANCESTOR_DIRS.has(lower)) {
      return { blocked: true, reason: `blocked_secret_directory:${lower}` };
    }
  }
  return { blocked: false };
}

/** Verifies that `targetPath` lies strictly inside `canonicalRoot` with no blocked/dot segments. */
export function isContainedPreviewPath(canonicalRoot: string, targetPath: string): boolean {
  const rel = relative(canonicalRoot, targetPath);
  if (!rel || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  return !isBlockedPreviewPath(parts).blocked;
}

export type OpenPreviewFileResult =
  | { ok: true; handle: FileHandle; size: number }
  | { ok: false; status: 403 | 404 | 413; reason: string };

function errnoCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Opens a preview file once with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` and validates its identity
 * before any byte is read:
 * 1. `realpath` must remain strictly inside `canonicalRoot` and pass the secret blocklist;
 * 2. `(dev, ino)` of `lstat(targetPath)`, `lstat(realpath)`, and `handle.stat()` must match;
 * 3. the opened descriptor must be a regular file with `nlink === 1n` and `ino !== 0n` (blocking
 *    hardlink escapes such as hardlinking `~/.ssh` or `.env` into the previewed folder);
 * 4. byte size must not exceed `maxResponseBytes`.
 */
export async function openPreviewFile(
  canonicalRoot: string,
  targetPath: string,
  options: {
    maxResponseBytes: number;
    warn: (message: string) => void;
  },
): Promise<OpenPreviewFileResult> {
  let handle: FileHandle;
  try {
    handle = await open(targetPath, PREVIEW_OPEN_FLAGS);
  } catch (error) {
    const code = errnoCodeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, status: 404, reason: "not_found" };
    }
    if (code === "ELOOP") {
      options.warn(`[browser-local-preview] blocked symlink open: ${targetPath}`);
      return { ok: false, status: 403, reason: "symlink_blocked" };
    }
    if (code === "EISDIR" || code === "EACCES" || code === "EPERM" || code === "ENXIO") {
      return { ok: false, status: 403, reason: `open_denied:${code}` };
    }
    return { ok: false, status: 404, reason: "open_failed" };
  }

  let accepted = false;
  try {
    const [pathLstat, named] = await Promise.all([
      lstat(targetPath, { bigint: true }),
      realpath(targetPath),
    ]);
    if (!pathLstat.isFile()) {
      return { ok: false, status: 403, reason: "not_regular_file" };
    }
    if (!isContainedPreviewPath(canonicalRoot, named)) {
      options.warn(`[browser-local-preview] blocked path outside root: ${targetPath}`);
      return { ok: false, status: 403, reason: "outside_root" };
    }
    const [namedLstat, opened] = await Promise.all([
      lstat(named, { bigint: true }),
      handle.stat({ bigint: true }),
    ]);
    if (!opened.isFile()) {
      return { ok: false, status: 403, reason: "fd_not_regular_file" };
    }
    if (
      opened.dev !== pathLstat.dev ||
      opened.ino !== pathLstat.ino ||
      opened.dev !== namedLstat.dev ||
      opened.ino !== namedLstat.ino
    ) {
      options.warn(`[browser-local-preview] opened file identity changed: ${targetPath}`);
      return { ok: false, status: 403, reason: "inode_mismatch" };
    }
    if (opened.nlink !== 1n) {
      options.warn(
        `[browser-local-preview] rejected multi-link file (nlink=${opened.nlink}): ${targetPath}`,
      );
      return { ok: false, status: 403, reason: "hardlink_blocked" };
    }
    if (opened.ino === 0n) {
      options.warn(`[browser-local-preview] file identity unavailable: ${targetPath}`);
      return { ok: false, status: 403, reason: "zero_inode" };
    }
    if (opened.size > BigInt(options.maxResponseBytes)) {
      options.warn(
        `[browser-local-preview] rejected oversized file (${opened.size} bytes): ${targetPath}`,
      );
      return { ok: false, status: 413, reason: "payload_too_large" };
    }
    accepted = true;
    return { ok: true, handle, size: Number(opened.size) };
  } catch (error) {
    const code = errnoCodeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, status: 404, reason: "not_found" };
    }
    return { ok: false, status: 403, reason: "validation_failed" };
  } finally {
    if (!accepted) {
      await handle.close().catch(() => undefined);
    }
  }
}

export type ParsedByteRange =
  | { satisfiable: true; start: number; end: number }
  | { satisfiable: false };

/**
 * Parses a single RFC 9110 `Range: bytes=...` header. Multi-range requests, invalid syntax,
 * empty files, and out-of-bounds ranges return `{ satisfiable: false }`.
 */
export function parseSingleByteRange(rangeHeader: string, totalSize: number): ParsedByteRange {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    return { satisfiable: false };
  }
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim());
  if (!match) return { satisfiable: false };
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (!startRaw && !endRaw) return { satisfiable: false };

  if (!startRaw) {
    const suffixLength = Number(endRaw);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { satisfiable: false };
    }
    const clamped = Math.min(suffixLength, totalSize);
    return { satisfiable: true, start: totalSize - clamped, end: totalSize - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { satisfiable: false };
  }
  if (!endRaw) {
    return { satisfiable: true, start, end: totalSize - 1 };
  }
  const parsedEnd = Number(endRaw);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return { satisfiable: false };
  }
  return { satisfiable: true, start, end: Math.min(parsedEnd, totalSize - 1) };
}

export function previewMimeTypeForPath(filePath: string): string {
  return PREVIEW_MIME_BY_EXTENSION[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function buildPreviewResponseHeaders(input: {
  filePath: string;
  contentLength: number;
  range?: { start: number; end: number };
  totalSize: number;
}): Headers {
  const mimeType = previewMimeTypeForPath(input.filePath);
  const headers = new Headers({
    "Content-Type": mimeType,
    "Content-Length": String(input.contentLength),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
  });
  if (input.range) {
    headers.set("Content-Range", `bytes ${input.range.start}-${input.range.end}/${input.totalSize}`);
  }
  if (mimeType === "image/svg+xml") {
    headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  } else if (!HTML_MIME_TYPES.has(mimeType)) {
    headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  }
  return headers;
}
