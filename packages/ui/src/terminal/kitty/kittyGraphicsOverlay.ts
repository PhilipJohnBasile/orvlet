// Kitty graphics in the terminal pane (specs/terminal-kitty-graphics.md, rows 2445 and 2447): attaches the protocol
// store to an xterm.js terminal. Graphics sequences are cut out of the output stream before xterm sees them; images are
// drawn on canvases above the screen, anchored to buffer lines with markers so they scroll with the text.
import type { IMarker, Terminal } from "@xterm/xterm";
import { KittyGraphicsStore, type KittyCursorContext, type KittyGraphicsServices, type KittyPlacement } from "./kittyGraphicsStore.js";
import { KittyStreamSplitter, parseKittyCommand } from "./kittyGraphicsProtocol.js";

export interface KittyGraphicsHost {
  /** Writes a reply to the program running in the terminal (its standard input). */
  reply(text: string): void;
  readFile(request: { path: string; medium: "f" | "t"; offset: number; size: number }): Promise<{ ok: true; base64: string } | { ok: false; error: string }>;
}

export function browserGraphicsServices(host: KittyGraphicsHost): KittyGraphicsServices {
  return {
    decodeBase64(text) {
      try {
        const binary = atob(text);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return bytes;
      } catch {
        return null;
      }
    },
    async inflate(bytes, maxBytes) {
      try {
        const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
        const parts: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            return null;
          }
          parts.push(value);
        }
        const out = new Uint8Array(total);
        let at = 0;
        for (const part of parts) {
          out.set(part, at);
          at += part.byteLength;
        }
        return out;
      } catch {
        return null;
      }
    },
    async decodePng(bytes) {
      try {
        const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: "image/png" }));
        // Refuse before allocating the pixel buffer.
        if (bitmap.width > 10_000 || bitmap.height > 10_000 || bitmap.width * bitmap.height > 16 * 1024 * 1024) {
          bitmap.close();
          return null;
        }
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext("2d");
        if (!context) return null;
        context.drawImage(bitmap, 0, 0);
        const data = context.getImageData(0, 0, bitmap.width, bitmap.height);
        bitmap.close();
        return { width: data.width, height: data.height, rgba: new Uint8Array(data.data.buffer.slice(0)) };
      } catch {
        return null;
      }
    },
    async readFile(request) {
      const result = await host.readFile(request);
      if (!result.ok) return result;
      const bytes = this.decodeBase64(result.base64);
      return bytes ? { ok: true, bytes } : { ok: false, error: "The file data could not be decoded." };
    },
  };
}

interface Drawn {
  canvas: HTMLCanvasElement;
  key: string;
}

export class KittyGraphicsOverlay {
  readonly store: KittyGraphicsStore;
  private readonly splitter = new KittyStreamSplitter();
  private readonly layer: HTMLDivElement;
  private readonly markers = new Map<number, IMarker>();
  private readonly drawn = new Map<number, Drawn>();
  private readonly frameCanvases = new WeakMap<Uint8Array, HTMLCanvasElement>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor(private readonly term: Terminal, private readonly host: KittyGraphicsHost) {
    this.store = new KittyGraphicsStore(browserGraphicsServices(host));
    this.layer = document.createElement("div");
    this.layer.setAttribute("data-testid", "terminal-kitty-layer");
    this.layer.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:5";
    const screen = term.element?.querySelector(".xterm-screen") ?? term.element;
    (screen as HTMLElement | null)?.appendChild(this.layer);
    this.disposables.push(term.onScroll(() => this.render()), term.onResize(() => this.render()), term.onRender(() => this.render()));
  }

  /** Writes terminal output: graphics are executed in order with the text around them; the rest goes to xterm. */
  write(text: string, mapText: (text: string) => string = (value) => value): void {
    for (const segment of this.splitter.push(text)) {
      if (segment.kind === "text") this.term.write(mapText(segment.text));
      else if (segment.kind === "graphics") this.runGraphics(segment.body);
    }
  }

  private runGraphics(body: string) {
    const command = parseKittyCommand(body);
    if (!command) return;
    // The cursor is read after all earlier text was parsed: xterm runs write callbacks in order.
    this.term.write("", () => {
      if (this.disposed) return;
      const buffer = this.term.buffer.active;
      const marker = this.term.registerMarker(0);
      const cell = this.cellSize();
      const cursor: KittyCursorContext = { row: buffer.baseY + buffer.cursorY, col: buffer.cursorX, cellWidth: cell.width, cellHeight: cell.height, bufferCols: this.term.cols };
      this.chain = this.chain.then(async () => {
        const known = new Set(this.store.placements.keys());
        const outcome = await this.store.handle(command, cursor);
        for (const key of this.store.placements.keys()) if (!known.has(key) && marker) this.markers.set(key, marker);
        for (const reply of outcome.replies) this.host.reply(reply);
        if (outcome.advance) {
          const column = cursor.col + outcome.advance.cols + 1;
          this.term.write(`${"\n".repeat(Math.max(0, outcome.advance.rows - 1))}\u001b[${Math.min(column, this.term.cols)}G`);
        }
        if (outcome.changed) this.render();
      });
    });
  }

  private cellSize(): { width: number; height: number } {
    const screen = this.term.element?.querySelector(".xterm-screen") as HTMLElement | null;
    const width = screen && this.term.cols ? screen.clientWidth / this.term.cols : 0;
    const height = screen && this.term.rows ? screen.clientHeight / this.term.rows : 0;
    return { width: width || 9, height: height || 18 };
  }

  private frameCanvas(rgba: Uint8Array, width: number, height: number): HTMLCanvasElement {
    let canvas = this.frameCanvases.get(rgba);
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer), width, height), 0, 0);
      this.frameCanvases.set(rgba, canvas);
    }
    return canvas;
  }

  render(): void {
    if (this.disposed) return;
    const buffer = this.term.buffer.active;
    const cell = this.cellSize();
    const live = new Set<number>();
    // Placements follow their buffer lines; one whose line was trimmed away is gone.
    for (const [key, placement] of this.store.placements) {
      const marker = this.markers.get(key);
      if (marker) {
        if (marker.line < 0) {
          this.store.placements.delete(key);
          this.markers.delete(key);
          continue;
        }
        placement.row = marker.line;
      }
    }
    for (const [key, placement] of this.store.placements) {
      const image = this.store.images.get(placement.imageId);
      if (!image) continue;
      const position = this.store.resolvePosition(placement);
      const top = (position.row - buffer.viewportY) * cell.height + placement.offsetY;
      const visible = position.row + placement.rows > buffer.viewportY && position.row < buffer.viewportY + this.term.rows;
      if (!visible) continue;
      live.add(key);
      let entry = this.drawn.get(key);
      if (!entry) {
        const canvas = document.createElement("canvas");
        canvas.setAttribute("data-testid", "terminal-kitty-image");
        canvas.style.cssText = "position:absolute;image-rendering:auto";
        this.layer.appendChild(canvas);
        entry = { canvas, key: "" };
        this.drawn.set(key, entry);
      }
      const frame = image.frames[Math.min(image.currentFrame, image.frames.length) - 1] ?? image.frames[0]!;
      const width = Math.max(1, Math.round(placement.cols * cell.width));
      const height = Math.max(1, Math.round(placement.rows * cell.height));
      const signature = `${image.id}:${image.currentFrame}:${placement.srcX},${placement.srcY},${placement.srcW},${placement.srcH}:${width}x${height}:${frame.rgba.byteLength}:${(frame.rgba[0] ?? 0)},${(frame.rgba[frame.rgba.length - 1] ?? 0)}`;
      entry.canvas.style.left = `${position.col * cell.width + placement.offsetX}px`;
      entry.canvas.style.top = `${top}px`;
      entry.canvas.style.zIndex = String(placement.zIndex);
      entry.canvas.dataset.imageId = String(image.id);
      entry.canvas.dataset.frame = String(image.currentFrame);
      entry.canvas.dataset.row = String(position.row);
      entry.canvas.dataset.col = String(position.col);
      if (entry.key !== signature) {
        entry.key = signature;
        entry.canvas.width = width;
        entry.canvas.height = height;
        entry.canvas.style.width = `${width}px`;
        entry.canvas.style.height = `${height}px`;
        const context = entry.canvas.getContext("2d");
        context?.clearRect(0, 0, width, height);
        const source = this.frameCanvas(frame.rgba, image.width, image.height);
        context?.drawImage(source, placement.srcX, placement.srcY, Math.max(1, placement.srcW), Math.max(1, placement.srcH), 0, 0, width, height);
      }
    }
    for (const [key, entry] of this.drawn) {
      if (!live.has(key)) {
        entry.canvas.remove();
        this.drawn.delete(key);
      }
    }
    this.scheduleAnimation();
  }

  private scheduleAnimation() {
    for (const placement of this.store.placements.values()) this.animate(placement);
  }

  private animate(placement: KittyPlacement) {
    const id = placement.imageId;
    if (this.timers.has(id)) return;
    const next = this.store.nextFrame(id);
    if (!next) return;
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        if (this.disposed) return;
        this.store.advanceFrame(id, next.frame);
        this.render();
      }, next.delayMs),
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const disposable of this.disposables) disposable.dispose();
    this.layer.remove();
  }
}
