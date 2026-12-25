/**
 * `pageImages` browser command (row 1811, specs/browser-pane-refresh-2026-10.md): every image asset
 * of the page in one call. A fixed read-only page script lists the images (img, srcset, picture
 * sources, icons, social preview images, SVG images, CSS backgrounds); each is then fetched through
 * the page's own network session with the DevTools `Network.loadNetworkResource` call, which sends
 * the page's cookies and is not limited by CORS, exactly like opening the image in a tab. Nothing on
 * the page changes and nothing is written to disk here: the bytes go back to the caller, which saves
 * them where the user's task allows.
 */
import type { BrowserCommand, BrowserCommandResult, BrowserPageImage } from "@orvlet/shared";
import type { BrowserCommandDone } from "./browserCommandResult.js";
import { executionError } from "./browserCommandResult.js";
import type { ControlledView } from "./browserCommandTypes.js";

export const PAGE_IMAGES_DEFAULT_MAX = 50;
export const PAGE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const PAGE_IMAGES_TOTAL_MAX_BYTES = 24 * 1024 * 1024;
const READ_CHUNK_BYTES = 512 * 1024;
const MAX_CANDIDATES = 400;

export interface PageImageCandidate {
  url: string;
  source: BrowserPageImage["source"];
  width?: number;
  height?: number;
  alt?: string;
}

/** The read-only script: lists the page's image URLs. It reads the DOM and computed styles only. */
export function pageImagesScript(includeBackgrounds: boolean): string {
  return `(() => {
  const found = [];
  const seen = new Set();
  const add = (raw, source, extra) => {
    if (!raw) return;
    let url;
    try { url = new URL(String(raw), document.baseURI).toString(); } catch (error) { return; }
    if (seen.has(url) || found.length >= ${MAX_CANDIDATES}) return;
    seen.add(url);
    found.push(Object.assign({ url, source }, extra || {}));
  };
  const largest = (srcset) => {
    let best = null; let bestWidth = -1;
    for (const part of String(srcset || '').split(',')) {
      const pieces = part.trim().split(/\\s+/);
      if (!pieces[0]) continue;
      const descriptor = pieces[1] || '';
      const width = descriptor.endsWith('w') ? parseFloat(descriptor) : descriptor.endsWith('x') ? parseFloat(descriptor) * 1000 : 0;
      if (width > bestWidth) { best = pieces[0]; bestWidth = width; }
    }
    return best;
  };
  for (const img of Array.from(document.images)) {
    const set = largest(img.getAttribute('srcset'));
    const alt = String(img.alt || '').slice(0, 200);
    add(img.currentSrc || img.src, 'img', { width: img.naturalWidth || 0, height: img.naturalHeight || 0, alt });
    if (set) add(set, 'srcset', { alt });
  }
  for (const source of Array.from(document.querySelectorAll('picture source[srcset]'))) add(largest(source.getAttribute('srcset')), 'srcset');
  for (const node of Array.from(document.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"], link[rel="mask-icon"]'))) add(node.getAttribute('href'), 'icon');
  for (const node of Array.from(document.querySelectorAll('meta[property="og:image"], meta[name="twitter:image"], meta[property="og:image:url"]'))) add(node.getAttribute('content'), 'meta');
  for (const node of Array.from(document.querySelectorAll('svg image'))) add(node.getAttribute('href') || node.getAttribute('xlink:href'), 'svg');
  if (${includeBackgrounds ? "true" : "false"}) {
    const nodes = Array.from(document.querySelectorAll('*')).slice(0, 4000);
    for (const node of nodes) {
      const value = getComputedStyle(node).backgroundImage;
      if (!value || value === 'none') continue;
      const pattern = /url\\((?:"([^"]+)"|'([^']+)'|([^)]+))\\)/g;
      let match;
      while ((match = pattern.exec(value))) add(match[1] || match[2] || match[3], 'background');
    }
  }
  return found;
})()`;
}

const SOURCES = new Set<BrowserPageImage["source"]>(["img", "srcset", "icon", "meta", "background", "svg"]);

/** Validates the script's answer; the page is never trusted. */
export function parsePageImageCandidates(value: unknown): PageImageCandidate[] {
  if (!Array.isArray(value)) return [];
  const out: PageImageCandidate[] = [];
  for (const item of value.slice(0, MAX_CANDIDATES)) {
    if (typeof item !== "object" || item === null) continue;
    const { url, source, width, height, alt } = item as Record<string, unknown>;
    if (typeof url !== "string" || url.length > 4096 || !SOURCES.has(source as BrowserPageImage["source"])) continue;
    out.push({
      url,
      source: source as BrowserPageImage["source"],
      ...(typeof width === "number" && Number.isFinite(width) && width >= 0 ? { width: Math.floor(width) } : {}),
      ...(typeof height === "number" && Number.isFinite(height) && height >= 0 ? { height: Math.floor(height) } : {}),
      ...(typeof alt === "string" && alt ? { alt: alt.slice(0, 200) } : {}),
    });
  }
  return out;
}

/** The image type from the first bytes, so a wrong or missing Content-Type is corrected. */
export function sniffImageMimeType(bytes: Uint8Array): string | undefined {
  const at = (index: number, ...values: number[]) => values.every((value, offset) => bytes[index + offset] === value);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(4, 0x66, 0x74, 0x79, 0x70) && (at(8, 0x61, 0x76, 0x69, 0x66) || at(8, 0x61, 0x76, 0x69, 0x73))) return "image/avif";
  if (at(0, 0x00, 0x00, 0x01, 0x00)) return "image/x-icon";
  if (at(0, 0x42, 0x4d)) return "image/bmp";
  const head = Buffer.from(bytes.subarray(0, 256)).toString("utf8").trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  return undefined;
}

interface FetchedImage {
  bytes: Buffer;
  mimeType: string;
}

function decodeDataUrl(url: string): FetchedImage | "invalid" {
  const match = /^data:([^,;]*)((?:;[^,;]*)*),(.*)$/su.exec(url);
  if (!match) return "invalid";
  const base64 = /;base64/iu.test(match[2] ?? "");
  try {
    const bytes = base64 ? Buffer.from(match[3] ?? "", "base64") : Buffer.from(decodeURIComponent(match[3] ?? ""), "utf8");
    return { bytes, mimeType: match[1] || "application/octet-stream" };
  } catch {
    return "invalid";
  }
}

async function loadThroughNetwork(view: ControlledView, frameId: string, url: string): Promise<FetchedImage | string> {
  const loaded = (await view.cdp.send("Network.loadNetworkResource", {
    frameId,
    url,
    options: { disableCache: false, includeCredentials: true },
  })) as { resource?: { success?: boolean; httpStatusCode?: number; stream?: string; headers?: Record<string, string> } };
  const resource = loaded.resource;
  if (!resource?.success || !resource.stream) return `http_${resource?.httpStatusCode ?? "error"}`;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = (await view.cdp.send("IO.read", { handle: resource.stream, size: READ_CHUNK_BYTES })) as { data?: string; base64Encoded?: boolean; eof?: boolean };
      const chunk = Buffer.from(part.data ?? "", part.base64Encoded ? "base64" : "utf8");
      total += chunk.length;
      if (total > PAGE_IMAGE_MAX_BYTES) return "too_large";
      chunks.push(chunk);
      if (part.eof) break;
    }
  } finally {
    await view.cdp.send("IO.close", { handle: resource.stream }).catch(() => undefined);
  }
  const headerType = Object.entries(resource.headers ?? {}).find(([name]) => name.toLowerCase() === "content-type")?.[1];
  return { bytes: Buffer.concat(chunks), mimeType: headerType?.split(";")[0]?.trim() || "application/octet-stream" };
}

export async function handlePageImages(
  view: ControlledView,
  command: Extract<BrowserCommand, { method: "pageImages" }>,
  done: BrowserCommandDone,
): Promise<BrowserCommandResult> {
  const maxImages = command.maxImages ?? PAGE_IMAGES_DEFAULT_MAX;
  const minPixels = command.minPixels ?? 0;
  const candidates = parsePageImageCandidates(await view.webContents.executeJavaScript(pageImagesScript(command.includeBackgrounds !== false)));
  let frameId = "";
  try {
    frameId = ((await view.cdp.send("Page.getFrameTree")) as { frameTree?: { frame?: { id?: string } } }).frameTree?.frame?.id ?? "";
  } catch (error) {
    return done(executionError(`page images: ${error instanceof Error ? error.message : String(error)}`));
  }
  const images: BrowserPageImage[] = [];
  const skipped: Array<{ url: string; reason: string }> = [];
  let totalBytes = 0;
  let truncated = false;
  for (const candidate of candidates) {
    if (images.length >= maxImages) {
      truncated = true;
      break;
    }
    if (minPixels > 0 && candidate.width !== undefined && candidate.height !== undefined && candidate.width > 0 && (candidate.width < minPixels || candidate.height < minPixels)) {
      skipped.push({ url: shortUrl(candidate.url), reason: "smaller_than_minPixels" });
      continue;
    }
    let fetched: FetchedImage | string;
    if (candidate.url.startsWith("data:")) {
      const decoded = decodeDataUrl(candidate.url);
      fetched = decoded === "invalid" ? "invalid_data_url" : decoded.bytes.length > PAGE_IMAGE_MAX_BYTES ? "too_large" : decoded;
    } else if (/^https?:/iu.test(candidate.url)) {
      try {
        fetched = frameId ? await loadThroughNetwork(view, frameId, candidate.url) : "no_frame";
      } catch {
        fetched = "fetch_failed";
      }
    } else {
      fetched = "unsupported_scheme";
    }
    if (typeof fetched === "string") {
      skipped.push({ url: shortUrl(candidate.url), reason: fetched });
      continue;
    }
    const mimeType = sniffImageMimeType(fetched.bytes) ?? (fetched.mimeType.startsWith("image/") ? fetched.mimeType : undefined);
    if (!mimeType) {
      skipped.push({ url: shortUrl(candidate.url), reason: "not_an_image" });
      continue;
    }
    if (totalBytes + fetched.bytes.length > PAGE_IMAGES_TOTAL_MAX_BYTES) {
      skipped.push({ url: shortUrl(candidate.url), reason: "total_size_limit" });
      truncated = true;
      continue;
    }
    totalBytes += fetched.bytes.length;
    images.push({
      url: candidate.url.startsWith("data:") ? "data:" : candidate.url,
      source: candidate.source,
      mimeType,
      bytes: fetched.bytes.length,
      base64: fetched.bytes.toString("base64"),
      ...(candidate.width ? { width: candidate.width } : {}),
      ...(candidate.height ? { height: candidate.height } : {}),
      ...(candidate.alt ? { alt: candidate.alt } : {}),
    });
  }
  return done({ ok: true, pageImages: { images, skipped, truncated } });
}

function shortUrl(url: string): string {
  return url.startsWith("data:") ? "data:" : url.slice(0, 300);
}
