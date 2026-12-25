// File mention modes (specs/file-mention-modes.md): how an @file mention reaches the model.
// `path` hands the agent only the path (the existing markdown path link), `contents` inlines the file
// (bounded) and `summary` inlines a local-model summary. Pure functions; no I/O.

export const FILE_MENTION_MODES = ["path", "contents", "summary"] as const;
export type FileMentionMode = (typeof FILE_MENTION_MODES)[number];
export const DEFAULT_FILE_MENTION_MODE: FileMentionMode = "path";

export const FILE_MENTION_MODE_LABELS: Record<FileMentionMode, string> = {
  path: "Path only",
  contents: "Contents",
  summary: "Summary",
};

/** Largest file the composer will inline. Larger files are cut and marked truncated. */
export const FILE_MENTION_CONTENTS_MAX_BYTES = 30_000;
const CONTENTS_SCHEME = "file-contents://";
const SUMMARY_SCHEME = "file-summary://";

export function normalizeFileMentionMode(value: unknown): FileMentionMode {
  return FILE_MENTION_MODES.includes(value as FileMentionMode) ? (value as FileMentionMode) : DEFAULT_FILE_MENTION_MODE;
}

/** The destination of a contents or summary link; a path link keeps the plain relative path. */
export function fileMentionDestination(relativePath: string, mode: FileMentionMode): string | undefined {
  if (mode === "path") return undefined;
  const scheme = mode === "contents" ? CONTENTS_SCHEME : SUMMARY_SCHEME;
  return `${scheme}${encodeURIComponent(relativePath.trim())}`;
}

/** Reads the mode and workspace-relative path a link destination carries. */
export function parseFileMentionDestination(destination: string): { mode: "contents" | "summary"; relativePath: string } | undefined {
  const mode = destination.startsWith(CONTENTS_SCHEME) ? "contents" : destination.startsWith(SUMMARY_SCHEME) ? "summary" : undefined;
  if (!mode) return undefined;
  try {
    const relativePath = decodeURIComponent(destination.slice((mode === "contents" ? CONTENTS_SCHEME : SUMMARY_SCHEME).length));
    return relativePath ? { mode, relativePath } : undefined;
  } catch {
    return undefined;
  }
}

const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "ico", "pdf", "zip", "gz", "tar", "tgz", "7z", "rar", "dmg", "pkg",
  "exe", "dll", "so", "dylib", "bin", "o", "a", "class", "jar", "wasm", "mp3", "wav", "m4a", "flac", "mp4", "mov", "mkv",
  "avi", "webm", "ttf", "otf", "woff", "woff2", "sqlite", "db", "safetensors", "gguf", "pt", "onnx", "npy", "psd", "key", "numbers", "pages",
]);
const SECRET_NAMES = /(^|\/)(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(json|ya?ml|toml)|.*\.(pem|p12|pfx|keystore|jks|kdbx|ppk))$/iu;

export type ContentsRefusal = "outside-workspace" | "binary" | "secret";

/** Why a file cannot be inlined as contents, or undefined when its path is acceptable. */
export function refuseContentsPath(relativePath: string): { reason: ContentsRefusal; message: string } | undefined {
  const path = relativePath.trim();
  if (!path || path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:[\\/]/u.test(path) || path.split(/[\\/]/u).includes("..")) {
    return { reason: "outside-workspace", message: "Not attached: the file is outside the workspace." };
  }
  if (SECRET_NAMES.test(path.replaceAll("\\", "/"))) {
    return { reason: "secret", message: "Not attached: the file looks like it holds secrets." };
  }
  const extension = /\.([A-Za-z0-9]+)$/u.exec(path)?.[1]?.toLowerCase();
  if (extension && BINARY_EXTENSIONS.has(extension)) {
    return { reason: "binary", message: "Not attached: the file is binary." };
  }
  return undefined;
}

export interface FileMentionCost {
  mode: FileMentionMode;
  tokens: number;
  /** `tokenizer` when the selected model's own tokenizer counted the text; `estimate` otherwise. */
  basis: "estimate" | "tokenizer";
  truncated: boolean;
  available: boolean;
  note?: string;
}

/** Roughly 4 characters per token, the same estimate the app uses elsewhere; labelled as an estimate. */
export function estimateFileMentionTokens(chars: number): number {
  return Math.max(1, Math.ceil(chars / 4));
}

/** The cost of a choice whose text the selected model's tokenizer counted (row 2781). */
export function measuredFileMentionCost(mode: FileMentionMode, tokens: number, truncated = false): FileMentionCost {
  return {
    mode,
    tokens: Math.max(0, Math.round(tokens)),
    basis: "tokenizer",
    truncated,
    available: true,
    ...(truncated ? { note: `Truncated to ${FILE_MENTION_CONTENTS_MAX_BYTES} characters` } : {}),
  };
}

export function fileMentionCost(input: {
  mode: FileMentionMode;
  relativePath: string;
  sizeBytes: number | undefined;
}): FileMentionCost {
  const { mode, relativePath, sizeBytes } = input;
  if (mode === "path") {
    return { mode, tokens: estimateFileMentionTokens(relativePath.length + 8), basis: "estimate", truncated: false, available: true };
  }
  if (mode === "summary") {
    return { mode, tokens: 0, basis: "estimate", truncated: false, available: false, note: "Choose Summary to write one with the local model." };
  }
  const refusal = refuseContentsPath(relativePath);
  if (refusal) return { mode, tokens: 0, basis: "estimate", truncated: false, available: false, note: refusal.message };
  if (sizeBytes === undefined) return { mode, tokens: 0, basis: "estimate", truncated: false, available: true, note: "Size unknown" };
  const truncated = sizeBytes > FILE_MENTION_CONTENTS_MAX_BYTES;
  return {
    mode,
    tokens: estimateFileMentionTokens(Math.min(sizeBytes, FILE_MENTION_CONTENTS_MAX_BYTES)),
    basis: "estimate",
    truncated,
    available: true,
    ...(truncated ? { note: `Truncated to ${FILE_MENTION_CONTENTS_MAX_BYTES} characters` } : {}),
  };
}
