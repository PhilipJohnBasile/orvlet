// `tab.pageImages()` and `tab.extractData()` (row 1811, specs/browser-pane-refresh-2026-10.md).
// The browser does the reading (every image through the page's own session, a copy of the page
// data through a read-only sandbox); this module only shapes the options and saves image files.
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, extname, resolve, sep } from "node:path";
import type { BrowserPageImage } from "@orvlet/contracts/browser-control";
import { base64ToBytes } from "./result.js";

export interface PageImagesOptions {
  /** At most this many images (default 50, at most 100). */
  maxImages?: number;
  /** Skip images whose width or height is below this many pixels. */
  minPixels?: number;
  /** Include CSS background images (default true). */
  includeBackgrounds?: boolean;
  /** A folder inside the project, relative to the working directory; each image is saved there. */
  saveTo?: string;
}

export interface PageImageFile {
  url: string;
  source: BrowserPageImage["source"];
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
  alt?: string;
  /** The file written under `saveTo`, relative to the working directory (only with `saveTo`). */
  path?: string;
  /** The image bytes (only without `saveTo`). */
  data?: Uint8Array;
}

export interface PageImagesOutput {
  images: PageImageFile[];
  skipped: Array<{ url: string; reason: string }>;
  truncated: boolean;
}

const EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
  "image/bmp": ".bmp",
};

export function validatePageImagesOptions(options: PageImagesOptions): void {
  const bad = (name: string) => new TypeError(`tab.pageImages ${name} is not valid`);
  if (options.maxImages !== undefined && (!Number.isInteger(options.maxImages) || options.maxImages < 1 || options.maxImages > 100)) throw bad("maxImages (1-100)");
  if (options.minPixels !== undefined && (!Number.isInteger(options.minPixels) || options.minPixels < 0 || options.minPixels > 10_000)) throw bad("minPixels (0-10000)");
  if (options.includeBackgrounds !== undefined && typeof options.includeBackgrounds !== "boolean") throw bad("includeBackgrounds");
  if (options.saveTo !== undefined && (typeof options.saveTo !== "string" || !options.saveTo.trim() || options.saveTo.length > 500)) throw bad("saveTo");
}

/** A safe file name for the image: the URL's last segment, letters digits . _ - only, plus the index. */
export function pageImageFileName(index: number, image: Pick<BrowserPageImage, "url" | "mimeType">): string {
  let leaf = "image";
  try {
    leaf = decodeURIComponent(basename(new URL(image.url).pathname)) || "image";
  } catch {
    leaf = "image";
  }
  const stem = leaf.slice(0, leaf.length - extname(leaf).length).replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[-.]+|[-.]+$/gu, "").slice(0, 60) || "image";
  const extension = EXTENSIONS[image.mimeType] ?? (extname(leaf).toLowerCase().replace(/[^.a-z0-9]/gu, "").slice(0, 6) || ".img");
  return `${String(index + 1).padStart(3, "0")}-${stem}${extension}`;
}

/** Writes the images under `saveTo` inside the working directory; refuses a folder that leaves it. */
export async function savePageImages(images: readonly BrowserPageImage[], saveTo: string, cwd: string = process.cwd()): Promise<PageImageFile[]> {
  const root = await realpath(cwd);
  const target = resolve(root, saveTo);
  if (target !== root && !target.startsWith(root + sep)) throw new Error("tab.pageImages saveTo must stay inside the working directory");
  await mkdir(target, { recursive: true });
  const real = await realpath(target);
  if (real !== root && !real.startsWith(root + sep)) throw new Error("tab.pageImages saveTo must stay inside the working directory");
  const out: PageImageFile[] = [];
  for (const [index, image] of images.entries()) {
    const name = pageImageFileName(index, image);
    await writeFile(resolve(real, name), base64ToBytes(image.base64));
    out.push({ ...describe(image), path: resolve(real, name).slice(root.length + 1) });
  }
  return out;
}

export function describe(image: BrowserPageImage): PageImageFile {
  const { base64: _base64, ...rest } = image;
  return rest;
}
