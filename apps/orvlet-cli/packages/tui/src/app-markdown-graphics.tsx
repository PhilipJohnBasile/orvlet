import { BoxRenderable, FrameBufferRenderable, RGBA, TextRenderable, type Renderable, type RenderContext } from "@mbears/opentui-core";
import React from "react";
import {
  admittedGraphicalSource, isTuiRasterResult, TUI_RASTER_LIMITS,
  type TuiMarkdownRasterizer, type TuiRasterKind, type TuiRasterRequest,
  type TuiRasterResult, type TuiRasterTheme,
} from "./app-markdown-raster.js";

type Raster = Extract<TuiRasterResult, { status: "ok" }>;
type Entry = { result: Raster; bytes: number };
/** The sole per-TUI projection owner: no accepted transcript or process state. */
export class TuiMarkdownGraphics {
  readonly port: TuiMarkdownRasterizer;
  private cache = new Map<string, Entry>();
  private pending = new Map<string, { controller: AbortController; promise: Promise<Raster | undefined> }>();
  private bytes = 0;
  private sequence = 0;
  private disposed = false;
  private disposal?: Promise<void>;
  constructor(port: TuiMarkdownRasterizer) { this.port = port; }
  request(kind: TuiRasterKind, source: string, widthCells: number, theme: TuiRasterTheme, signal: AbortSignal): Promise<Raster | undefined> {
    if (this.disposed || signal.aborted || !admittedGraphicalSource(kind, source)) return Promise.resolve(undefined);
    const key = JSON.stringify([kind, source, widthCells, theme]);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key); this.cache.set(key, cached);
      return Promise.resolve(cached.result);
    }
    // Each renderable has a unique lease. Cancellation never cancels another block's request.
    if (this.pending.size >= TUI_RASTER_LIMITS.pending) return Promise.resolve(undefined);
    const controller = new AbortController();
    const epoch = ++this.sequence;
    const request: TuiRasterRequest = { version: 1, requestId: "tui_" + String(epoch), epoch, kind, source, widthCells, theme };
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const pendingKey = request.requestId;
    const promise = Promise.resolve().then(() => this.port.render(request, controller.signal)).then((result) => {
      if (this.disposed || signal.aborted || controller.signal.aborted || !isTuiRasterResult(result, request)) return undefined;
      const bytes = result.rgba.byteLength;
      const old = this.cache.get(key);
      if (old) this.bytes -= old.bytes;
      this.cache.delete(key); this.cache.set(key, { result, bytes }); this.bytes += bytes;
      while (this.bytes > TUI_RASTER_LIMITS.cacheBytes || this.cache.size > TUI_RASTER_LIMITS.cacheEntries) {
        const oldest = this.cache.keys().next().value!;
        this.bytes -= this.cache.get(oldest)!.bytes; this.cache.delete(oldest);
      }
      return result;
    }, () => undefined).finally(() => {
      signal.removeEventListener("abort", onAbort); this.pending.delete(pendingKey);
    });
    this.pending.set(pendingKey, { controller, promise });
    return promise;
  }
  async dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    for (const pending of this.pending.values()) pending.controller.abort();
    this.cache.clear(); this.bytes = 0;
    this.disposal = this.port.dispose();
    await this.disposal;
  }
}
const GraphicsContext = React.createContext<TuiMarkdownGraphics | undefined>(undefined);
export function TuiMarkdownGraphicsProvider({ port, children }: { port?: TuiMarkdownRasterizer; children: React.ReactNode }) {
  const owner = React.useMemo(() => port ? new TuiMarkdownGraphics(port) : undefined, [port]);
  React.useEffect(() => () => {
    // This presentation provider cannot acknowledge effect cleanup. CLI shutdown still awaits
    // and reports the same port's retained failure; observe it here to avoid an unhandled promise.
    void owner?.dispose().catch(() => {});
  }, [owner]);
  return React.createElement(GraphicsContext.Provider, { value: owner }, children);
}
export function useTuiMarkdownGraphics() { return React.useContext(GraphicsContext); }

/** Public framebuffer projection; raster cells are not selectable. Source always is. */
export class TuiGraphicalBlock extends BoxRenderable {
  private generation = 0;
  private controller?: AbortController;
  private frame?: FrameBufferRenderable;
  private semantic?: Renderable;
  private previousWidth = 0;
  /** The accepted layout and the width it was requested for; a small width change redraws it. */
  private raster?: Raster;
  private rasterWidth = 0;
  constructor(
    private context: RenderContext, private owner: TuiMarkdownGraphics,
    private kind: TuiRasterKind, private source: string, private theme: TuiRasterTheme,
    private fallback: () => Renderable,
  ) {
    super(context, { flexDirection: "column", width: "100%", gap: 1 });
    this.add(new TextRenderable(context, {
      content: (kind === "mermaid" ? "Mermaid source:\n" : "Math source:\n") + source,
      fg: theme === "dark" ? "#f2f2f2" : "#161a1d", selectable: true,
    }));
    this.onLifecyclePass = () => {
      const width = Math.max(0, Math.min(240, Math.floor(this.width)));
      if (width === this.previousWidth) return;
      // A scrollbar appearing or the layout shifting by a cell or two must not discard a finished layout:
      // that collapses the block, flips the width again and relaunches the renderer in a loop.
      if (this.raster && this.frame && width >= 20 && Math.abs(width - this.rasterWidth) <= TuiGraphicalBlock.WIDTH_TOLERANCE_CELLS) {
        this.previousWidth = width;
        this.drawFrame(this.raster, width);
      } else this.refresh(width);
    };
  }
  static readonly WIDTH_TOLERANCE_CELLS = 3;
  private drawFrame(raster: Raster, width: number) {
    if (this.frame) { this.remove(this.frame.id); this.frame.destroy(); this.frame = undefined; }
    const height = Math.max(1, Math.ceil(raster.height / raster.width * width / 2));
    this.frame = new FrameBufferRenderable(this.context, { width, height });
    const intensities = rasterCellIntensities(raster, width * 2, height * 4, this.theme);
    this.frame.frameBuffer.drawGrayscaleBufferSupersampled(0, 0, intensities, width * 2, height * 4,
      RGBA.fromHex(this.theme === "dark" ? "#f2f2f2" : "#161a1d"),
      RGBA.fromHex(this.theme === "dark" ? "#161a1d" : "#ffffff"));
    this.add(this.frame, 0);
    if (this.semantic) { this.remove(this.semantic.id); this.semantic.destroy(); this.semantic = undefined; }
    this.context.requestRender();
  }
  private refresh(width: number) {
    this.previousWidth = width;
    const generation = ++this.generation;
    this.controller?.abort(); this.controller = new AbortController();
    if (this.frame) { this.remove(this.frame.id); this.frame.destroy(); this.frame = undefined; }
    this.raster = undefined;
    // The ordinary semantic Markdown renderer remains useful while pending, refused or failed.
    if (!this.semantic) {
      this.semantic = this.fallback(); this.add(this.semantic, 0);
    }
    if (width < 20) return;
    void this.owner.request(this.kind, this.source, width, this.theme, this.controller.signal).then((raster) => {
      const current = Math.max(0, Math.min(240, Math.floor(this.width)));
      if (!raster || this.isDestroyed || generation !== this.generation || this.controller?.signal.aborted
        || Math.abs(current - width) > TuiGraphicalBlock.WIDTH_TOLERANCE_CELLS || current < 20) return;
      this.raster = raster; this.rasterWidth = width; this.previousWidth = current;
      this.drawFrame(raster, current);
    }).catch(() => {
      // Failed raster allocation keeps semantic presentation and selectable original source.
      if (generation === this.generation && this.frame) {
        this.remove(this.frame.id); this.frame.destroy(); this.frame = undefined;
      }
    });
  }
  protected override destroySelf() {
    ++this.generation; this.controller?.abort(); super.destroySelf();
  }
}
export function rasterCellIntensities(raster: Pick<Raster, "width" | "height" | "rgba">, width: number, height: number, theme: TuiRasterTheme) {
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = (Math.min(raster.height - 1, Math.floor(y * raster.height / height)) * raster.width
      + Math.min(raster.width - 1, Math.floor(x * raster.width / width))) * 4;
    const luminance = (0.2126 * raster.rgba[at]! + 0.7152 * raster.rgba[at + 1]! + 0.0722 * raster.rgba[at + 2]!) / 255;
    const alpha = raster.rgba[at + 3]! / 255;
    out[y * width + x] = (theme === "dark" ? luminance : 1 - luminance) * alpha;
  }
  return out;
}
