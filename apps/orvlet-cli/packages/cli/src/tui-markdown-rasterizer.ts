// CLI adapter owns assets, one process and bounded serialized work. No runtime/model session edge.
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import type { TuiMarkdownRasterizer, TuiRasterAssetManifest, TuiRasterRequest, TuiRasterResult } from "@orvlet/tui";
type RasterContract = Pick<typeof import("@orvlet/tui"),
  "admittedGraphicalSource" | "isTuiRasterRequest" | "isTuiRasterResult" | "TUI_RASTER_LIMITS" | "TUI_RASTER_VERSION">;
type RasterLimits = RasterContract["TUI_RASTER_LIMITS"];
import type { Page, Route } from "playwright-core";
import { launchMarkdownBrowser, type MarkdownBrowser, type MarkdownGraphicsSettings } from "./tui-markdown-raster-launch.js";

export const MARKDOWN_RENDERER_ORIGIN = "https://orvlet-markdown.invalid";
type Asset = { bytes: Uint8Array; contentType: string };
export type MarkdownAssets = Map<string, Asset>;
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
function failure(reason: Extract<TuiRasterResult, { status: "fallback" }>["reason"]): TuiRasterResult { return { status: "fallback", reason }; }

export async function readMarkdownAssets(manifestUrl: URL, rendererVersion: string): Promise<MarkdownAssets> {
  if (manifestUrl.protocol !== "file:") throw new Error("invalid-assets");
  const path = fileURLToPath(manifestUrl);
  if (!(await lstat(path)).isFile()) throw new Error("invalid-assets");
  const raw = await readFile(path);
  if (raw.length > 262_144) throw new Error("invalid-assets");
  const manifest = JSON.parse(raw.toString("utf8")) as TuiRasterAssetManifest;
  if (manifest.version !== 1 || manifest.rendererVersion !== rendererVersion
    || !Array.isArray(manifest.files) || manifest.files.length < 4 || manifest.files.length > 512) throw new Error("invalid-assets");
  const assets: MarkdownAssets = new Map();
  let total = 0;
  for (const file of manifest.files) {
    if (!file || typeof file.path !== "string" || !/^[a-zA-Z0-9_./-]{1,180}$/u.test(file.path)
      || file.path.startsWith("/") || file.path.split("/").some((part) => !part || part === "." || part === "..")
      || !/^[a-f0-9]{64}$/u.test(file.sha256) || !Number.isInteger(file.bytes) || file.bytes < 1 || file.bytes > 16_777_216
      || !["text/html", "text/javascript", "text/css", "font/woff", "font/woff2", "font/ttf", "text/plain", "application/json"].includes(file.contentType)
      || assets.has("/" + file.path)) throw new Error("invalid-assets");
    const target = resolve(dirname(path), file.path);
    if (!target.startsWith(dirname(path) + sep)) throw new Error("invalid-assets");
    let component = dirname(path);
    for (const part of file.path.split("/")) {
      component = join(component, part);
      if ((await lstat(component)).isSymbolicLink()) throw new Error("invalid-assets");
    }
    const stat = await lstat(target);
    if (!stat.isFile() || stat.size !== file.bytes) throw new Error("invalid-assets");
    total += file.bytes;
    if (total > 67_108_864) throw new Error("invalid-assets");
    const bytes = await readFile(target);
    if (bytes.byteLength !== file.bytes || hash(bytes) !== file.sha256) throw new Error("invalid-assets");
    assets.set("/" + file.path, { bytes, contentType: file.contentType });
  }
  for (const entry of ["/index.html", "/browser.js", "/browser.css", "/licenses/NOTICE.txt"]) {
    if (!assets.has(entry)) throw new Error("invalid-assets");
  }
  return assets;
}
/** Exact fixed-origin GET only. No decoded traversal, query, redirect, external/file/data fetch. */
export function rendererAssetForUrl(assets: MarkdownAssets, url: string, method: string): Asset | undefined {
  if (method !== "GET") return undefined;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return undefined; }
  if (url !== parsed.href || /%/u.test(url) || parsed.origin !== MARKDOWN_RENDERER_ORIGIN || parsed.search || parsed.hash || parsed.username || parsed.password
    || parsed.href !== MARKDOWN_RENDERER_ORIGIN + parsed.pathname) return undefined;
  return assets.get(parsed.pathname);
}
export function decodeMarkdownPng(bytes: Uint8Array, expected: { width: number; height: number }, limits: RasterLimits): Uint8Array {
  const png = Buffer.from(bytes);
  if (png.length < 33 || png.length > limits.pngBytes
    || !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || png.readUInt32BE(8) !== 13 || png.toString("ascii", 12, 16) !== "IHDR") throw new Error("invalid-raster");
  const width = png.readUInt32BE(16); const height = png.readUInt32BE(20);
  if (width < 1 || height < 1 || width * height > limits.pixels
    || width !== expected.width || height !== expected.height || png[24] !== 8 || ![2, 6].includes(png[25]!)
    || png[28] !== 0) throw new Error("invalid-raster");
  const decoded = PNG.sync.read(png, { checkCRC: true });
  if (decoded.width !== width || decoded.height !== height || decoded.data.byteLength !== width * height * 4) throw new Error("invalid-raster");
  return new Uint8Array(decoded.data);
}
async function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })]); }
  finally { clearTimeout(timer!); }
}
export type MarkdownRasterizerOptions = {
  contract: RasterContract;
  assetManifestUrl: URL; settings: Promise<MarkdownGraphicsSettings>; env: NodeJS.ProcessEnv;
  /** Effects injection for deterministic source tests; production default owns the OS sandbox. */
  launch?: typeof launchMarkdownBrowser;
  readAssets?: typeof readMarkdownAssets;
};
export function createTuiMarkdownRasterizer(options: MarkdownRasterizerOptions): TuiMarkdownRasterizer {
  const { admittedGraphicalSource, isTuiRasterRequest, isTuiRasterResult, TUI_RASTER_LIMITS, TUI_RASTER_VERSION } = options.contract;
  let assets: MarkdownAssets | undefined;
  let browser: MarkdownBrowser | undefined;
  let disabled = false; let disposed = false; let pending = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const controllers = new Set<AbortController>();
  let disposal: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let launchSettlement: Promise<void> | undefined;
  async function closeBrowser() {
    if (closing) return closing;
    const owned = browser;
    if (!owned) return;
    // Retain both ownership and a failed close. A later dispose must not forget the child.
    const attempt = bounded(Promise.resolve().then(() => owned.dispose()), TUI_RASTER_LIMITS.cleanupMs)
      .catch((cause: unknown) => { disabled = true; throw new Error("cleanup-failed", { cause }); });
    closing = attempt;
    await attempt;
    if (browser === owned) browser = undefined;
    if (closing === attempt) closing = undefined;
  }
  async function run(request: TuiRasterRequest, signal: AbortSignal): Promise<TuiRasterResult> {
    if (signal.aborted) return { status: "cancelled" };
    if (disposed || disabled) return failure("disposed");
    const settings = await options.settings;
    if (signal.aborted) return { status: "cancelled" };
    if (settings.mode === "off") return failure("unavailable");
    try { assets ??= await (options.readAssets ?? readMarkdownAssets)(options.assetManifestUrl, TUI_RASTER_VERSION); }
    catch { disabled = true; return failure("invalid-assets"); }
    if (signal.aborted) return { status: "cancelled" };
    try {
      if (closing) await closing;
      if (disabled) return failure("disposed");
      if (!browser) {
        const launching = Promise.resolve().then(() => (options.launch ?? launchMarkdownBrowser)(settings, options.env));
        let expired = false;
        // The launch deadline bounds presentation, not process ownership. Keep settlement in
        // disposal's barrier until a late browser is closed, or the bounded barrier rejects.
        launchSettlement = launching.then(async (owned) => {
          browser = owned;
          if (expired || disposed || disabled) await closeBrowser();
        }, () => undefined);
        void launchSettlement.catch(() => { disabled = true; });
        try {
          const owned = await bounded(launching, TUI_RASTER_LIMITS.launchMs);
          if (!disposed && !disabled) browser = owned;
        } catch (error) {
          expired = true; disabled = true;
          if (browser) await closeBrowser();
          throw error;
        }
      }
    }
    catch { disabled = true; return signal.aborted ? { status: "cancelled" } : failure("unavailable"); }
    if (signal.aborted || disposed) { await closeBrowser(); return { status: "cancelled" }; }
    let page: Page | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const context = browser!.context;
      let closePromise: Promise<void> | undefined;
      const close = () => closePromise ??= closeBrowser();
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => { void close().then(() => reject(new Error("cancelled")), () => reject(new Error("disposed"))); };
        signal.addEventListener("abort", onAbort!, { once: true });
      });
      const work = async () => {
        // A fresh page per block prevents macros, DOM listeners and source state crossing requests.
        page = await context.newPage();
        page.on("popup", (popup) => { void popup.close(); });
        page.on("download", (download) => { void download.cancel(); });
        await page.routeWebSocket("**/*", (socket) => socket.close());
        await page.route("**/*", async (route: Route) => {
          const asset = rendererAssetForUrl(assets!, route.request().url(), route.request().method());
          if (!asset) { await route.abort(); return; }
          await route.fulfill({ body: Buffer.from(asset.bytes), contentType: asset.contentType, headers: {
            "Content-Security-Policy": "default-src 'none'; script-src 'sha256-" + createHash("sha256").update(assets!.get("/browser.js")!.bytes).digest("base64") + "'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'",
            "X-Content-Type-Options": "nosniff",
          } });
        });
        await page.goto(MARKDOWN_RENDERER_ORIGIN + "/index.html", { waitUntil: "load", timeout: TUI_RASTER_LIMITS.requestMs });
        const size = await page.evaluate(async (r) => {
          const render = (window as unknown as { orvletRenderMarkdown: (request: TuiRasterRequest) => Promise<{ width: number; height: number }> }).orvletRenderMarkdown;
          return render(r);
        }, request);
        if (signal.aborted || disposed) throw new Error("cancelled");
        if (!size || !Number.isInteger(size.width) || !Number.isInteger(size.height)
          || size.width < 1 || size.width !== request.widthCells * 8 || size.height < 1 || size.height > 4096
          || size.width * size.height > TUI_RASTER_LIMITS.pixels) throw new Error("invalid-raster");
        const png = await page.screenshot({ type: "png", clip: { x: 0, y: 0, ...size }, timeout: TUI_RASTER_LIMITS.requestMs });
        const result: TuiRasterResult = { status: "ok", requestId: request.requestId, epoch: request.epoch,
          sourceDigest: hash(request.source), rendererVersion: TUI_RASTER_VERSION, ...size, rgba: decodeMarkdownPng(png, size, TUI_RASTER_LIMITS) };
        if (signal.aborted || disposed) throw new Error("cancelled");
        if (!isTuiRasterResult(result, request)) throw new Error("invalid-raster");
        return result;
      };
      const result = await bounded(Promise.race([work(), aborted]), TUI_RASTER_LIMITS.requestMs);
      return result;
    } catch (error) {
      await closeBrowser();
      if (signal.aborted || disposed) return { status: "cancelled" };
      const code = error instanceof Error ? error.message : "";
      return failure(code === "timeout" ? "timeout" : code === "invalid-raster" ? "invalid-raster" : "render-failed");
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      if (page && browser) {
        try { await bounded(page.close(), TUI_RASTER_LIMITS.cleanupMs); } catch { await closeBrowser(); }
      }
    }
  }
  return {
    render(request, signal) {
      if (!isTuiRasterRequest(request) || !admittedGraphicalSource(request.kind, request.source)) return Promise.resolve(failure("invalid-source"));
      if (signal.aborted) return Promise.resolve({ status: "cancelled" });
      if (disposed || disabled) return Promise.resolve(failure("disposed"));
      if (pending >= TUI_RASTER_LIMITS.pending) return Promise.resolve(failure("busy"));
      const controller = new AbortController();
      const onAbort = () => controller.abort(); signal.addEventListener("abort", onAbort, { once: true });
      controllers.add(controller); pending++;
      const result = tail.then(() => run(request, controller.signal)).catch(() => failure("disposed"));
      tail = result.finally(() => { pending--; controllers.delete(controller); signal.removeEventListener("abort", onAbort); });
      return result;
    },
    dispose() {
      return disposal ??= (async () => {
        disposed = true; for (const controller of controllers) controller.abort();
        try {
          await bounded(tail, TUI_RASTER_LIMITS.launchMs + TUI_RASTER_LIMITS.cleanupMs);
          if (launchSettlement) await bounded(launchSettlement, TUI_RASTER_LIMITS.launchMs + TUI_RASTER_LIMITS.cleanupMs);
        } catch (cause) {
          disabled = true; throw new Error("cleanup-unsettled", { cause });
        }
        await closeBrowser(); assets = undefined;
      })();
    },
  };
}
