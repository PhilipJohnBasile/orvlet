import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ORVLET_LOCAL_PREVIEW_SCHEME } from "../embeddedBrowserNavigationPolicy.js";
import type {
  BrowserLocalPreviewContract,
  BrowserLocalPreviewOptions,
} from "./contract.js";
import {
  DEFAULT_PREVIEW_MAX_RESPONSE_BYTES,
  buildPreviewResponseHeaders,
  isBlockedPreviewPath,
  isBlockedPreviewRootDirectory,
  isContainedPreviewPath,
  openPreviewFile,
  parseSingleByteRange,
} from "./security.js";

export const DEFAULT_PREVIEW_DIRECTORY_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_PREVIEW_MAX_DIRECTORIES = 64;

const ALLOWED_LOCAL_HTML_EXTENSION_RE = /\.(?:x?html?)$/iu;
const HMAC_HEX_HOST_RE = /^[a-f0-9]{64}$/u;

export const BROWSER_LOCAL_PREVIEW_PRIVILEGES = {
  scheme: ORVLET_LOCAL_PREVIEW_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
  },
} as const;

interface RegisteredDirectoryEntry {
  root: string;
  rootUrl: string;
  allowedRootUrls: Set<string>;
  documents: Set<string>;
  served: Set<string>;
  token: string;
  expiresAt: number;
  lastAccessedAt: number;
}

/**
 * Decodes a signed `orvlet-local-preview:` URL back to its underlying `file://` URL for UI display
 * or external-browser opening. Decoding carries zero authorization semantics.
 */
export function decodeBrowserLocalPreviewSourceUrl(input: string): string {
  try {
    const url = new URL(input);
    if (url.protocol !== `${ORVLET_LOCAL_PREVIEW_SCHEME}:`) return input;
    const [, encodedRoot, ...encodedSegments] = url.pathname.split("/");
    if (!encodedRoot || encodedSegments.length === 0) return input;
    const root = new URL(decodeURIComponent(encodedRoot));
    if (root.protocol !== "file:" || root.host || !root.pathname.endsWith("/")) return input;
    const source = new URL(encodedSegments.join("/"), root);
    if (!source.href.startsWith(root.href)) return input;
    source.search = url.search;
    source.hash = url.hash;
    return source.href;
  } catch {
    return input;
  }
}

function constantTimeHexEqual(leftHex: string, rightHex: string): boolean {
  if (!HMAC_HEX_HOST_RE.test(leftHex) || !HMAC_HEX_HOST_RE.test(rightHex)) return false;
  const left = Buffer.from(leftHex, "hex");
  const right = Buffer.from(rightHex, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createBrowserLocalPreview(
  options: BrowserLocalPreviewOptions = {},
): BrowserLocalPreviewContract {
  const warn = options.warn ?? (() => undefined);
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_PREVIEW_DIRECTORY_TTL_MS;
  const maxDirectories = options.maxDirectories ?? DEFAULT_PREVIEW_MAX_DIRECTORIES;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_PREVIEW_MAX_RESPONSE_BYTES;

  // Ephemeral 256-bit HMAC-SHA256 signing key scoped to this Main process only; never persisted.
  const key = randomBytes(32);
  const sign = (rootUrl: string) => createHmac("sha256", key).update(rootUrl).digest("hex");
  const directories = new Map<string, RegisteredDirectoryEntry>();

  const pruneExpired = (observedAt: number) => {
    for (const [root, entry] of directories) {
      if (entry.expiresAt <= observedAt) directories.delete(root);
    }
  };

  const evictLeastRecentlyUsed = () => {
    while (directories.size > maxDirectories) {
      let oldestRoot: string | undefined;
      let oldestAccess = Number.POSITIVE_INFINITY;
      for (const [root, entry] of directories) {
        if (entry.lastAccessedAt < oldestAccess) {
          oldestAccess = entry.lastAccessedAt;
          oldestRoot = root;
        }
      }
      if (!oldestRoot) return;
      directories.delete(oldestRoot);
    }
  };

  return {
    async resolveNavigation(input) {
      const source = new URL(input);
      if (source.protocol !== "file:") return input;
      if (source.username || source.password || (source.hostname !== "" && source.hostname !== "localhost")) {
        throw new Error("Network or authenticated file URLs cannot be previewed.");
      }
      if (!ALLOWED_LOCAL_HTML_EXTENSION_RE.test(decodeURIComponent(source.pathname))) {
        throw new Error("Only local HTML files can be previewed.");
      }

      const filePath = fileURLToPath(source);
      const requestedDir = resolve(dirname(filePath));
      const requestedDirCheck = isBlockedPreviewRootDirectory(requestedDir);
      if (requestedDirCheck.blocked) {
        throw new Error(`Preview directory is not allowed (${requestedDirCheck.reason}).`);
      }
      const canonicalRoot = await realpath(requestedDir);
      const rootCheck = isBlockedPreviewRootDirectory(canonicalRoot);
      if (rootCheck.blocked) {
        throw new Error(`Preview directory is not allowed (${rootCheck.reason}).`);
      }

      const entryName = basename(filePath);
      const entryCheck = isBlockedPreviewPath([entryName]);
      if (entryCheck.blocked) {
        throw new Error(`HTML entry file is not allowed (${entryCheck.reason}).`);
      }

      const canonicalEntryPath = resolve(canonicalRoot, entryName);
      const opened = await openPreviewFile(canonicalRoot, canonicalEntryPath, { maxResponseBytes, warn });
      if (!opened.ok) {
        throw new Error(`HTML file cannot be previewed (${opened.reason}).`);
      }
      await opened.handle.close().catch(() => undefined);

      const canonicalFile = await realpath(filePath);
      if (canonicalFile !== canonicalEntryPath || !isContainedPreviewPath(canonicalRoot, canonicalFile)) {
        throw new Error("HTML file is outside the authorized preview directory.");
      }

      const canonicalRootUrl = pathToFileURL(canonicalRoot + sep).href;
      const sourceRootUrl = pathToFileURL(requestedDir + sep).href;
      if (new URL(canonicalRootUrl).host || new URL(sourceRootUrl).host) {
        throw new Error("Network share directories cannot be previewed.");
      }

      const observedAt = now();
      pruneExpired(observedAt);
      const token = sign(canonicalRootUrl);
      const existing = directories.get(canonicalRoot);
      const allowedRootUrls = existing ? new Set(existing.allowedRootUrls) : new Set<string>();
      allowedRootUrls.add(canonicalRootUrl);
      allowedRootUrls.add(sourceRootUrl);
      directories.set(canonicalRoot, {
        root: canonicalRoot,
        rootUrl: canonicalRootUrl,
        allowedRootUrls,
        documents: existing?.documents ?? new Set(),
        served: existing?.served ?? new Set(),
        token,
        expiresAt: observedAt + ttlMs,
        lastAccessedAt: observedAt,
      });
      evictLeastRecentlyUsed();

      const previewUrl = new URL(
        `${ORVLET_LOCAL_PREVIEW_SCHEME}://${token}/${encodeURIComponent(sourceRootUrl)}/${encodeURIComponent(entryName)}`,
      );
      previewUrl.search = source.search;
      previewUrl.hash = source.hash;
      return previewUrl.href;
    },

    verifiedResources(documentUrl, urls) {
      pruneExpired(now());
      const page = documentUrl.split(/[?#]/u, 1)[0] ?? "";
      const active = [...directories.values()].find((entry) => entry.documents.has(page));
      if (!active) return [];
      const parsed = new URL(page);
      const prefix = `${parsed.protocol}//${parsed.host}/${parsed.pathname.split("/")[1]}/`;
      const verified = new Set([decodeBrowserLocalPreviewSourceUrl(page)]);
      for (const raw of urls) {
        if (verified.size >= 200) break;
        const address = raw.split(/[?#]/u, 1)[0] ?? "";
        if (address.startsWith(prefix) && (active.served.has(address) || active.documents.has(address))) {
          verified.add(decodeBrowserLocalPreviewSourceUrl(address));
        }
      }
      return [...verified];
    },

    async respond(request) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      let url: URL;
      let rootUrl: string;
      let segments: string[];
      try {
        url = new URL(request.url);
        const [, encodedRoot, ...encodedSegments] = url.pathname.split("/");
        rootUrl = decodeURIComponent(encodedRoot ?? "");
        segments = encodedSegments.map((part) => decodeURIComponent(part));
      } catch {
        return new Response(null, { status: 403 });
      }

      if (
        url.protocol !== `${ORVLET_LOCAL_PREVIEW_SCHEME}:` ||
        url.port ||
        url.username ||
        url.password ||
        !rootUrl
      ) {
        return new Response(null, { status: 403 });
      }

      const observedAt = now();
      pruneExpired(observedAt);
      let active: RegisteredDirectoryEntry | undefined;
      for (const entry of directories.values()) {
        if (entry.allowedRootUrls.has(rootUrl)) {
          active = entry;
          break;
        }
      }
      if (
        !active ||
        !constantTimeHexEqual(url.hostname, active.token) ||
        !constantTimeHexEqual(url.hostname, sign(active.rootUrl))
      ) {
        return new Response(null, { status: 403 });
      }

      let canonicalRoot: string;
      try {
        const parsedRootUrl = new URL(rootUrl);
        if (parsedRootUrl.protocol !== "file:" || parsedRootUrl.host) {
          return new Response(null, { status: 403 });
        }
        const rootPath = resolve(fileURLToPath(parsedRootUrl));
        if (isBlockedPreviewRootDirectory(rootPath).blocked) {
          return new Response(null, { status: 403 });
        }
        canonicalRoot = await realpath(rootPath);
      } catch {
        return new Response(null, { status: 403 });
      }

      if (canonicalRoot !== active.root) {
        return new Response(null, { status: 403 });
      }
      active.lastAccessedAt = observedAt;
      const targetPath = resolve(canonicalRoot, ...segments);
      const document = /\.x?html?$/iu.test(targetPath);
      const served = document ? active.documents : active.served;
      const remember = () => {
        if (request.method !== "GET" || url.pathname.length > 4096) return;
        const key = url.href.split(/[?#]/u, 1)[0]!;
        served.delete(key);
        if (served.size >= (document ? 64 : 512)) served.delete(served.values().next().value!);
        served.add(key);
      };

      const segmentCheck = isBlockedPreviewPath(segments);
      if (segmentCheck.blocked) {
        warn(`[browser-local-preview] blocked restricted resource (${segmentCheck.reason}): ${segments.join("/")}`);
        return new Response(null, { status: 403 });
      }

      const opened = await openPreviewFile(canonicalRoot, targetPath, { maxResponseBytes, warn });
      if (!opened.ok) {
        return new Response(null, { status: opened.status });
      }

      const { handle, size } = opened;
      const rangeHeader = request.headers.get("range");
      if (rangeHeader !== null) {
        const parsedRange = parseSingleByteRange(rangeHeader, size);
        if (!parsedRange.satisfiable) {
          await handle.close().catch(() => undefined);
          return new Response(null, {
            status: 416,
            headers: {
              "Content-Range": `bytes */${size}`,
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          });
        }
        const headers = buildPreviewResponseHeaders({
          filePath: targetPath,
          contentLength: parsedRange.end - parsedRange.start + 1,
          range: parsedRange,
          totalSize: size,
        });
        if (request.method === "HEAD") {
          await handle.close().catch(() => undefined);
          return new Response(null, { status: 206, headers });
        }
        try {
          const stream = Readable.toWeb(
            handle.createReadStream({ start: parsedRange.start, end: parsedRange.end }),
          ) as unknown as ReadableStream<Uint8Array>;
          remember();
          return new Response(stream, { status: 206, headers });
        } catch {
          await handle.close().catch(() => undefined);
          return new Response(null, { status: 500 });
        }
      }

      const headers = buildPreviewResponseHeaders({
        filePath: targetPath,
        contentLength: size,
        totalSize: size,
      });
      if (request.method === "HEAD" || size === 0) {
        await handle.close().catch(() => undefined);
        remember();
        return new Response(request.method === "HEAD" ? null : new Uint8Array(0), { status: 200, headers });
      }
      try {
        const stream = Readable.toWeb(
          handle.createReadStream({ start: 0, end: size - 1 }),
        ) as unknown as ReadableStream<Uint8Array>;
        remember();
        return new Response(stream, { status: 200, headers });
      } catch {
        await handle.close().catch(() => undefined);
        return new Response(null, { status: 500 });
      }
    },

    async revokeDirectory(rootDir) {
      const resolved = resolve(rootDir);
      const resolvedUrl = pathToFileURL(resolved + sep).href;
      let canonical: string | undefined;
      try {
        canonical = await realpath(rootDir);
      } catch {
        canonical = undefined;
      }
      if (canonical && directories.delete(canonical)) {
        return true;
      }
      if (directories.delete(resolved)) {
        return true;
      }
      for (const [key, entry] of directories) {
        if (entry.allowedRootUrls.has(resolvedUrl)) {
          directories.delete(key);
          return true;
        }
      }
      return false;
    },

    revokeAll() {
      directories.clear();
    },

    listAuthorizedDirectories() {
      pruneExpired(now());
      return [...directories.values()].map(({ root, rootUrl, expiresAt }) => ({
        root,
        rootUrl,
        expiresAt,
      }));
    },
  };
}
