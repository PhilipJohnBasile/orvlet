// Scoped live reload for local HTML pages in the embedded browser (specs/browser-local-servers.md, row 3319).
// Tracks only local resources actually loaded by the page (DOM tags, recursive CSS @import/url(...),
// and Performance resource entries), caps tracked files at 200 and non-recursive watched directories
// at 16, fingerprints as `mtime:size:fnv1a`, debounces 300 ms, and restores scroll position after reload.
import { useEffect, useRef, useState } from "react";
import type { IFileService, IFileWatcherService } from "@orvlet/services";
import type { FileWatchEvent } from "@orvlet/shared";
import { getContainingDirectoryPath } from "@/lib/path.js";
import { safeWebviewCall } from "@/embeddedBrowserHelpers.js";
import { decodeBrowserLocalPreviewUrl } from "@/lib/browserPreviewUrl.js";
import { logger } from "@/logger.js";

export const LIVE_RELOAD_DEBOUNCE_MS = 300;
export const MAX_TRACKED_RESOURCES = 200;
export const MAX_WATCHED_DIRECTORIES = 16;


const IGNORED_PATH_SEGMENT_RE = /[\\/](?:node_modules|\.git)(?:[\\/]|$)/u;
const MAX_FINGERPRINT_TEXT_BYTES = 256 * 1024;

export const READ_RESOURCE_URLS_EXPRESSION = `(() => {
  const urls = [location.href, ...performance.getEntriesByType("resource").map((entry) => entry.name)];
  for (const element of document.querySelectorAll("link[href], script[src], img, source, video, audio, iframe[src], embed[src], object[data]")) {
    for (const value of [element.href, element.src, element.currentSrc, element.data, element.poster]) {
      if (typeof value === "string" && value) urls.push(value);
    }
  }
  const visit = (sheet, depth) => {
    if (!sheet || depth > 4 || urls.length > 2000) return;
    const base = sheet.href || location.href;
    if (sheet.href) urls.push(sheet.href);
    let rules;
    try { rules = sheet.cssRules; } catch { return; }
    for (const rule of rules) {
      if (rule.styleSheet) visit(rule.styleSheet, depth + 1);
      for (const match of rule.cssText.matchAll(/url\\(\\s*["']?([^"')]+)["']?\\s*\\)/g)) {
        try { urls.push(new URL(match[1], base).href); } catch {}
      }
    }
  };
  for (const sheet of document.styleSheets) visit(sheet, 0);
  return urls;
})()`;

const COLLECT_RESOURCES_SCRIPT = `new Promise((resolve) => {
  const collect = () => resolve(${READ_RESOURCE_URLS_EXPRESSION});
  if (document.readyState === "complete") collect();
  else { window.addEventListener("load", collect, { once: true }); setTimeout(collect, 5000); }
})`;
const READ_SCROLL_SCRIPT = "({ x: window.scrollX, y: window.scrollY })";
const buildRestoreScrollScript = (x: number, y: number) => `new Promise((resolve) => {
  const restore = () => { window.scrollTo(${x}, ${y}); resolve(true); };
  if (document.readyState === "complete") restore();
  else window.addEventListener("load", restore, { once: true });
})`;

export { browserPreviewDisplayUrl, decodeBrowserLocalPreviewUrl } from "@/lib/browserPreviewUrl.js";

/** Converts a `file://` or signed `orvlet-local-preview://` URL into a local filesystem path. */
export function fileUrlToLocalPath(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(decodeBrowserLocalPreviewUrl(url));
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (parsed.host) return `//${parsed.host}${pathname}`;
  return /^\/[a-zA-Z]:\//u.test(pathname) ? pathname.slice(1) : pathname || null;
}

export function shouldLiveReloadForChange(changedPath: string | undefined): boolean {
  return !changedPath || !IGNORED_PATH_SEGMENT_RE.test(changedPath);
}

export function liveReloadPathKey(path: string): string {
  return path.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
}

/** 32-bit FNV-1a hash encoded as 8-char lowercase hex for compact content fingerprinting. */
export function fnv1aHash(content: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < content.length; index += 1) {
    hash ^= content.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export interface LiveReloadResources {
  paths: Map<string, string>;
  fingerprints: Map<string, string>;
}

/** Deduplicates and caps loaded local resource URLs at `MAX_TRACKED_RESOURCES` (200), keeping `mainFilePath` first. */
export function collectLiveReloadResourcePaths(mainFilePath: string, urls: unknown): string[] {
  const result = new Map<string, string>([[liveReloadPathKey(mainFilePath), mainFilePath]]);
  if (Array.isArray(urls)) {
    for (const url of urls) {
      if (result.size >= MAX_TRACKED_RESOURCES) break;
      if (typeof url !== "string") continue;
      const path = fileUrlToLocalPath(url);
      if (path && shouldLiveReloadForChange(path)) result.set(liveReloadPathKey(path), path);
    }
  }
  return [...result.values()];
}

/** Returns unique non-recursive watch directories for the tracked resources, capped at `MAX_WATCHED_DIRECTORIES` (16). */
export function resolveLiveReloadWatchDirectories(paths: readonly string[]): string[] {
  const directories = new Map<string, string>();
  for (const path of paths) {
    if (directories.size >= MAX_WATCHED_DIRECTORIES) break;
    const directory = getContainingDirectoryPath(path);
    if (directory) directories.set(liveReloadPathKey(directory), directory);
  }
  return [...directories.values()];
}

async function fingerprintPath(fileService: IFileService | undefined, path: string): Promise<string> {
  if (!fileService) return "unknown";
  try {
    const stat = await fileService.stat({ path });
    const meta = `${stat.mtimeMs ?? ""}:${stat.size ?? ""}`;
    try {
      const slice = await fileService.readTextFile({ path, offset: 0, length: MAX_FINGERPRINT_TEXT_BYTES });
      if (!slice.isBinary) return `${meta}:${fnv1aHash(slice.content)}`;
    } catch {
      // Binary or unreadable text falls back to metadata-only fingerprint.
    }
    return meta;
  } catch {
    return "missing";
  }
}

export async function fingerprintLiveReloadResources(
  fileService: IFileService | undefined,
  paths: readonly string[],
): Promise<LiveReloadResources> {
  const fingerprints = await Promise.all(paths.map((path) => fingerprintPath(fileService, path)));
  return {
    paths: new Map(paths.map((path) => [liveReloadPathKey(path), path])),
    fingerprints: new Map(paths.map((path, index) => [liveReloadPathKey(path), fingerprints[index]!])),
  };
}

/** Determines whether a directory watcher event affected one of the page's loaded resources. */
export async function isLiveReloadResourceChange(
  event: FileWatchEvent,
  resources: LiveReloadResources,
  fileService: IFileService | undefined,
): Promise<boolean> {
  if (event.changedPath) {
    return shouldLiveReloadForChange(event.changedPath) && resources.paths.has(liveReloadPathKey(event.changedPath));
  }
  if (!fileService) return true;
  const directoryKey = liveReloadPathKey(event.dirPath);
  const candidates = [...resources.paths].filter(([, path]) => {
    const directory = getContainingDirectoryPath(path);
    return directory !== null && liveReloadPathKey(directory) === directoryKey;
  });
  const current = await Promise.all(candidates.map(([, path]) => fingerprintPath(fileService, path)));
  return candidates.some(([key], index) => resources.fingerprints.get(key) !== current[index]);
}

export interface BrowserLiveReloadWebview {
  reload(): void;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  addEventListener(type: "dom-ready", listener: () => void): void;
  removeEventListener(type: "dom-ready", listener: () => void): void;
}

function readScroll(value: unknown): { x: number; y: number } | null {
  if (typeof value !== "object" || value === null) return null;
  const { x, y } = value as { x?: unknown; y?: unknown };
  return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export interface UseBrowserFileLiveReloadOptions {
  currentUrl: string;
  verifyResources: (urls: string[]) => Promise<string[]>;
  enabled: boolean;
  isOwnWrite?: (path: string) => Promise<boolean>;
  fileService: IFileService | undefined;
  fileWatcherService: IFileWatcherService | undefined;
  isVisible: boolean;
  webview: BrowserLiveReloadWebview | null;
}

/** Watches loaded local resources for a human browser tab, debouncing 300 ms and preserving scroll position. */
export function useBrowserFileLiveReload({
  currentUrl,
  verifyResources,
  enabled,
  fileService,
  fileWatcherService,
  isOwnWrite,
  isVisible,
  webview,
}: UseBrowserFileLiveReloadOptions): void {
  const filePath = enabled ? fileUrlToLocalPath(currentUrl) : null;
  const pendingRef = useRef(false);
  const reloadRef = useRef<() => void>(() => undefined);
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  const fileServiceRef = useRef(fileService);
  fileServiceRef.current = fileService;
  const isOwnWriteRef = useRef(isOwnWrite);
  isOwnWriteRef.current = isOwnWrite;
  const resourcesRef = useRef<LiveReloadResources | null>(null);
  const readResourcePathsRef = useRef<() => Promise<string[]>>(async () => []);
  const [watchDirectories, setWatchDirectories] = useState<readonly string[]>([]);

  useEffect(() => {
    if (!webview) { reloadRef.current = () => undefined; return; }
    let disposed = false;
    let restoreListener: (() => void) | null = null;
    const clearRestore = () => {
      if (restoreListener) webview.removeEventListener("dom-ready", restoreListener);
      restoreListener = null;
    };
    reloadRef.current = () => {
      pendingRef.current = false;
      void webview.executeJavaScript(READ_SCROLL_SCRIPT).catch(() => null).then((value) => {
        if (disposed) return;
        const scroll = readScroll(value);
        clearRestore();
        if (scroll && (scroll.x !== 0 || scroll.y !== 0)) {
          const listener = () => {
            clearRestore();
            void webview.executeJavaScript(buildRestoreScrollScript(scroll.x, scroll.y)).catch(() => undefined);
          };
          restoreListener = listener;
          webview.addEventListener("dom-ready", listener);
        }
        safeWebviewCall(() => webview.reload(), undefined);
      });
    };
    return () => { disposed = true; clearRestore(); reloadRef.current = () => undefined; };
  }, [webview]);

  useEffect(() => {
    if (!webview || !filePath) {
      resourcesRef.current = null;
      readResourcePathsRef.current = async () => [];
      setWatchDirectories([]);
      return;
    }
    let disposed = false;
    let generation = 0;
    const verifiedPaths = async (urls: unknown) => {
      const candidates = Array.isArray(urls)
        ? urls.filter((url): url is string => typeof url === "string" && url.length <= 8192).slice(0, 512)
        : [];
      const approved = await verifyResources(candidates).catch(() => []);
      if (disposed || !approved[0] || fileUrlToLocalPath(approved[0]) !== filePath) return [];
      return collectLiveReloadResourcePaths(filePath, approved);
    };
    const apply = async (urls: unknown) => {
      const current = ++generation;
      const paths = await verifiedPaths(urls);
      if (disposed || current !== generation) return;
      const resources = await fingerprintLiveReloadResources(fileServiceRef.current, paths);
      if (disposed || current !== generation) return;
      resourcesRef.current = resources;
      const directories = resolveLiveReloadWatchDirectories(paths);
      setWatchDirectories((prev) =>
        prev.length === directories.length && prev.every((dir, i) => dir === directories[i]) ? prev : directories,
      );
    };
    const collect = () =>
      webview.executeJavaScript(COLLECT_RESOURCES_SCRIPT).catch(() => null).then((urls) => (disposed ? undefined : apply(urls)));
    resourcesRef.current = null;
    void collect();
    const handleDomReady = () => void collect();
    webview.addEventListener("dom-ready", handleDomReady);
    readResourcePathsRef.current = () =>
      webview.executeJavaScript(READ_RESOURCE_URLS_EXPRESSION).catch(() => null).then(verifiedPaths);
    return () => {
      disposed = true;
      webview.removeEventListener("dom-ready", handleDomReady);
      readResourcePathsRef.current = async () => [];
    };
  }, [filePath, webview, verifyResources]);

  useEffect(() => {
    if (watchDirectories.length === 0 || !fileWatcherService) return;
    let cancelled = false;
    const watcherIds: string[] = [];
    const subscriptions: Array<{ dispose(): void }> = [];
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleReload = () => {
      pendingRef.current = true;
      if (!isVisibleRef.current) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (!cancelled && isVisibleRef.current && pendingRef.current) reloadRef.current();
      }, LIVE_RELOAD_DEBOUNCE_MS);
    };

    const handleChange = async (event: FileWatchEvent) => {
      const resources = resourcesRef.current;
      if (!resources?.paths.size) return;
      if (await isLiveReloadResourceChange(event, resources, fileServiceRef.current)) {
        if (cancelled) return;
        const mainFilePath = [...resources.paths.values()][0];
        const mainKey = mainFilePath === undefined ? null : liveReloadPathKey(mainFilePath);
        const refreshed = await fingerprintLiveReloadResources(fileServiceRef.current, [...resources.paths.values()]);
        if (cancelled) return;
        const changedKeys = event.changedPath
          ? [liveReloadPathKey(event.changedPath)]
          : [...refreshed.fingerprints].flatMap(([k, fp]) => (resources.fingerprints.get(k) === fp ? [] : [k]));
        const onlyMainChanged = mainKey !== null && changedKeys.length > 0 && changedKeys.every((k) => k === mainKey);
        const mainFp = mainKey === null ? undefined : refreshed.fingerprints.get(mainKey);
        if (onlyMainChanged && mainKey !== null && mainFp && mainFp !== "unknown" && mainFp !== "missing" && mainFp === resources.fingerprints.get(mainKey)) {
          return;
        }
        if (mainFilePath && onlyMainChanged && (await isOwnWriteRef.current?.(mainFilePath))) {
          if (!cancelled && resourcesRef.current === resources && mainFp !== undefined) {
            const nextFps = new Map(resources.fingerprints);
            nextFps.set(mainKey, mainFp);
            resourcesRef.current = { ...resources, fingerprints: nextFps };
          }
          return;
        }
        if (!cancelled) scheduleReload();
        return;
      }
      const changedPath = event.changedPath;
      if (!changedPath || cancelled || !shouldLiveReloadForChange(changedPath)) return;
      const changedKey = liveReloadPathKey(changedPath);
      const paths = await readResourcePathsRef.current();
      if (!cancelled && paths.some((path) => liveReloadPathKey(path) === changedKey)) scheduleReload();
    };

    for (const directory of watchDirectories) {
      void fileWatcherService.watch({ path: directory, recursive: false }).then(({ id }) => {
        if (cancelled) { void fileWatcherService.unwatch({ id }); return; }
        watcherIds.push(id);
        subscriptions.push(fileWatcherService.onDynamicChange(id)((event) => void handleChange(event)));
      }).catch((error: unknown) => {
        if (!cancelled) {
          logger.warn("[browser-use] failed to watch local preview directory for live reload", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    }

    return () => {
      cancelled = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      for (const sub of subscriptions) sub.dispose();
      for (const id of watcherIds) void fileWatcherService.unwatch({ id }).catch(() => undefined);
    };
  }, [watchDirectories, fileWatcherService]);

  useEffect(() => { pendingRef.current = false; }, [filePath]);
  useEffect(() => { if (isVisible && pendingRef.current) reloadRef.current(); }, [isVisible]);
}
