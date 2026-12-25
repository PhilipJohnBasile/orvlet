// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared visual-reply HTML source resolution, full-access path gating, viewport-height guarding,
// and safe local image inlining (specs/visual-replies.md, WS-1C).

import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  HTML_FILE_EXTENSION_PATTERN,
  HTML_PAGE_IMAGES_MAX_TOTAL_BYTES,
  HTML_PAGE_IMAGE_MAX_BYTES,
  HTML_PAGE_MAX_CHARS,
  HTML_PAGE_MAX_TOTAL_BYTES,
  findViewportHeightViolation,
  isHtmlDocumentStart,
  isNetworkFilePath,
  isValidImageBytes,
} from "@orvlet/shared/visual-replies";
import {
  hardLinkMayExposeSecret,
  isOrvletPrivateStatePath,
  isSecretFilePath,
} from "@orvlet/shared/secret-file-paths";
import type { ToolExecutionContext } from "../types.js";

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};

const IMG_SRC_PATTERN = /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']*)\2/giu;
const CSS_URL_PATTERN = /(\burl\(\s*)(["']?)([^"')\r\n]+?)\2(\s*\))/giu;

export const PATH_FULL_ACCESS_REFUSAL =
  "Pass html instead of path: only full-access turns may pass a file path.";

/**
 * True only when the current turn holds full-access file-read authority (`yolo` mode without plan
 * mode or a read-only profile, or an explicit unrestricted external-directory grant). Supervised,
 * default, plan, read-only, and contexts without a mode port fail closed.
 */
export function isFullAccessForHtmlPath(context: Partial<ToolExecutionContext>): boolean {
  if (context.sessionModePort?.isPlanEnabled?.() === true) return false;
  if (context.sessionModePort?.getReadOnlyProfileName?.()) return false;
  const mode = context.sessionModePort?.getMode?.();
  if (mode === "yolo") return true;
  if (mode !== undefined) return false;
  return context.externalDirectoryAccess?.unrestricted === true;
}

async function readBoundedFileNoFollow(filePath: string, maxBytes: number): Promise<{ bytes: Buffer; nlink: number }> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(filePath, flags);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error("not a regular file");
    }
    if (info.size > maxBytes) {
      throw new Error(`exceeds maximum size of ${maxBytes} bytes`);
    }
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { bytes: offset === buffer.length ? buffer : buffer.subarray(0, offset), nlink: info.nlink };
  } finally {
    await handle.close();
  }
}

export interface SafeHtmlFileReadOptions {
  workspaceRoot?: string;
  unrestrictedExternalAccess?: boolean;
  allowedExternalDirectories?: readonly string[];
}

function isInsideRoot(realRoot: string, resolvedPath: string): boolean {
  const rel = relative(realRoot, resolvedPath);
  if (rel === "") return false;
  return !rel.startsWith("..") && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

/** Reads an absolute local `.html`/`.htm` file with symlink, hard-link, workspace-root, secret-path, size and header checks. */
export async function readSafeHtmlDocumentFile(
  filePath: string,
  options?: SafeHtmlFileReadOptions,
): Promise<string> {
  const unreadable = `${filePath} is not a readable HTML document. Pass an absolute path to a regular .html file that starts with <!doctype html> or <html>, or pass html instead.`;
  const trimmed = filePath.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    !isAbsolute(trimmed) ||
    isNetworkFilePath(trimmed) ||
    !HTML_FILE_EXTENSION_PATTERN.test(trimmed) ||
    isSecretFilePath(trimmed) ||
    isOrvletPrivateStatePath(trimmed)
  ) {
    throw new Error(unreadable);
  }
  let resolvedPath: string;
  try {
    resolvedPath = await realpath(trimmed);
  } catch {
    throw new Error(unreadable);
  }
  if (
    !HTML_FILE_EXTENSION_PATTERN.test(resolvedPath) ||
    isSecretFilePath(resolvedPath) ||
    isOrvletPrivateStatePath(resolvedPath)
  ) {
    throw new Error(unreadable);
  }
  if (options?.workspaceRoot && options.unrestrictedExternalAccess !== true) {
    const realWorkspaceRoot = await realpath(options.workspaceRoot).catch(() =>
      resolve(options.workspaceRoot!),
    );
    let insideAllowedRoot = isInsideRoot(realWorkspaceRoot, resolvedPath);
    if (!insideAllowedRoot && options.allowedExternalDirectories?.length) {
      for (const extDir of options.allowedExternalDirectories) {
        const realExt = await realpath(extDir).catch(() => resolve(extDir));
        if (isInsideRoot(realExt, resolvedPath)) {
          insideAllowedRoot = true;
          break;
        }
      }
    }
    if (!insideAllowedRoot) {
      throw new Error(
        `${filePath} is outside the workspace root and cannot be read. Pass a workspace .html file path or inline html instead.`,
      );
    }
  }
  let bytes: Buffer;
  let nlink: number;
  try {
    const read = await readBoundedFileNoFollow(trimmed, HTML_PAGE_MAX_TOTAL_BYTES);
    bytes = read.bytes;
    nlink = read.nlink;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("exceeds maximum size")) {
      throw new Error(`${filePath} exceeds the maximum HTML page size (${HTML_PAGE_MAX_TOTAL_BYTES} bytes).`);
    }
    throw new Error(unreadable);
  }
  if (hardLinkMayExposeSecret(resolvedPath, { isFile: true, linkCount: nlink })) {
    throw new Error(unreadable);
  }
  const html = bytes.toString("utf8");
  if (html.length === 0 || html.length > HTML_PAGE_MAX_CHARS) {
    throw new Error(
      html.length === 0
        ? unreadable
        : `${filePath} is ${html.length} characters; the limit is ${HTML_PAGE_MAX_CHARS} characters.`,
    );
  }
  if (!isHtmlDocumentStart(html)) {
    throw new Error(unreadable);
  }
  return html;
}

/** Resolves XOR `html` vs full-access-gated `path` input into raw HTML. */
export async function resolveHtmlPageSource(
  input: { html?: string; path?: string },
  context: Partial<ToolExecutionContext>,
): Promise<string> {
  const hasHtml = input.html !== undefined;
  const hasPath = input.path !== undefined;
  if (hasHtml === hasPath) {
    throw new Error("Pass exactly one of html or path.");
  }
  if (hasHtml) return input.html!;
  if (!isFullAccessForHtmlPath(context)) {
    throw new Error(PATH_FULL_ACCESS_REFUSAL);
  }
  const workspaceRoot = context.workspaceRoot ?? context.workingDirectory;
  return readSafeHtmlDocumentFile(input.path!, {
    ...(workspaceRoot ? { workspaceRoot } : {}),
    unrestrictedExternalAccess: context.externalDirectoryAccess?.unrestricted === true,
    allowedExternalDirectories: context.externalDirectoryAccess?.directories,
  });
}

type CachedImage = { kind: "data-uri"; value: string; alreadyData: boolean } | { kind: "skip"; reason: string; isLocal: boolean };

async function resolveImageReference(
  rawSrc: string,
  realRoot: string,
  budget: { totalBytes: number },
): Promise<CachedImage> {
  const src = rawSrc.trim();
  if (!src) return { kind: "skip", reason: "not found", isLocal: true };
  if (/^data:/iu.test(src)) return { kind: "data-uri", value: src, alreadyData: true };
  if (/^(https?:|\/\/|blob:)/iu.test(src)) {
    return { kind: "skip", reason: "network images are not available to a page", isLocal: false };
  }
  const cleanSrc = src.split(/[?#]/u)[0]!;
  if (cleanSrc.includes("\0") || isNetworkFilePath(cleanSrc)) {
    return { kind: "skip", reason: "outside the project", isLocal: true };
  }
  const ext = extname(cleanSrc).toLowerCase();
  const mime = IMAGE_TYPES[ext];
  if (!mime) {
    return { kind: "skip", reason: "not a supported image type", isLocal: true };
  }
  try {
    const candidate = isAbsolute(cleanSrc) ? cleanSrc : join(realRoot, cleanSrc);
    const resolvedPath = await realpath(candidate);
    if (
      !isInsideRoot(realRoot, resolvedPath) ||
      isSecretFilePath(resolvedPath) ||
      isOrvletPrivateStatePath(resolvedPath)
    ) {
      return { kind: "skip", reason: "outside the project", isLocal: true };
    }
    const { bytes, nlink } = await readBoundedFileNoFollow(resolvedPath, HTML_PAGE_IMAGE_MAX_BYTES);
    if (hardLinkMayExposeSecret(resolvedPath, { isFile: true, linkCount: nlink })) {
      return { kind: "skip", reason: "outside the project", isLocal: true };
    }
    if (budget.totalBytes + bytes.byteLength > HTML_PAGE_IMAGES_MAX_TOTAL_BYTES) {
      return { kind: "skip", reason: "too large", isLocal: true };
    }
    if (!isValidImageBytes(bytes, ext)) {
      return { kind: "skip", reason: "not valid image data", isLocal: true };
    }
    budget.totalBytes += bytes.byteLength;
    return { kind: "data-uri", value: `data:${mime};base64,${bytes.toString("base64")}`, alreadyData: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("exceeds maximum size")) {
      return { kind: "skip", reason: "too large", isLocal: true };
    }
    return { kind: "skip", reason: "not found", isLocal: true };
  }
}

/**
 * Replaces each local `<img src>` and CSS `url(...)` image reference inside `root` with a verified
 * base64 data URI. Prevents `../` traversal, symlink escapes, hard-link aliasing, secret files, and
 * renamed non-image files.
 */
export async function embedLocalImages(
  html: string,
  root: string,
): Promise<{
  html: string;
  embedded: number;
  skipped: Array<{ src: string; reason: string }>;
  missingImages: string[];
}> {
  const skipped: Array<{ src: string; reason: string }> = [];
  const missingSet = new Set<string>();
  const cache = new Map<string, CachedImage>();
  const budget = { totalBytes: 0 };
  let embedded = 0;
  const realRoot = await realpath(root).catch(() => resolve(root));

  for (const match of html.matchAll(IMG_SRC_PATTERN)) {
    const src = match[3]!;
    if (!cache.has(src)) cache.set(src, await resolveImageReference(src, realRoot, budget));
  }
  for (const match of html.matchAll(CSS_URL_PATTERN)) {
    const src = match[3]!.trim();
    // Skip SVG fragment references like `url(#gradient)` and existing data URIs.
    if (!src || src.startsWith("#") || /^data:/iu.test(src)) continue;
    if (!cache.has(src)) cache.set(src, await resolveImageReference(src, realRoot, budget));
  }

  let out = html.replace(IMG_SRC_PATTERN, (_whole, head: string, quote: string, src: string) => {
    const entry = cache.get(src);
    if (entry?.kind === "data-uri") {
      if (!entry.alreadyData) embedded += 1;
      return `${head}${quote}${entry.value}${quote}`;
    }
    skipped.push({ src, reason: entry?.reason ?? "not embedded" });
    if (entry?.isLocal !== false) missingSet.add(src);
    return `${head}${quote}${quote}`;
  });

  out = out.replace(CSS_URL_PATTERN, (whole, prefix: string, quote: string, rawSrc: string, suffix: string) => {
    const src = rawSrc.trim();
    if (!src || src.startsWith("#") || /^data:/iu.test(src)) return whole;
    const entry = cache.get(src);
    if (entry?.kind === "data-uri") {
      if (!entry.alreadyData) embedded += 1;
      const q = quote || '"';
      return `${prefix}${q}${entry.value}${q}${suffix}`;
    }
    skipped.push({ src, reason: entry?.reason ?? "not embedded" });
    if (entry?.isLocal !== false) missingSet.add(src);
    return `${prefix}""${suffix}`;
  });

  const totalBytes = Buffer.byteLength(out, "utf8");
  if (totalBytes > HTML_PAGE_MAX_TOTAL_BYTES) {
    throw new Error(
      `With its images inlined the page is ${totalBytes} bytes; the limit is ${HTML_PAGE_MAX_TOTAL_BYTES} bytes. Use smaller images.`,
    );
  }
  return { html: out, embedded, skipped, missingImages: [...missingSet] };
}

export async function prepareVisualReplyHtml(
  input: { html?: string; path?: string },
  context: Partial<ToolExecutionContext>,
): Promise<{
  html: string;
  bytes: number;
  embedded: number;
  skipped: Array<{ src: string; reason: string }>;
  missingImages: string[];
}> {
  const rawHtml = await resolveHtmlPageSource(input, context);
  const violation = findViewportHeightViolation(rawHtml);
  if (violation) {
    throw new Error(violation.message);
  }
  const root = context.workspaceRoot ?? context.workingDirectory ?? process.cwd();
  const { html, embedded, skipped, missingImages } = await embedLocalImages(rawHtml, root);
  return {
    html,
    bytes: Buffer.byteLength(html, "utf8"),
    embedded,
    skipped,
    missingImages,
  };
}
