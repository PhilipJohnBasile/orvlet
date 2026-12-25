// Deterministic software rasterizer for motion frames (specs/editable-motion.md, "MP4 export").
// No OS fonts, no canvas, no randomness: the same frame value always yields the same bytes.
import { promisify } from "node:util";
import { inflate } from "node:zlib";
import { chartGeometry, type MotionFrame, type ResolvedElement } from "@orvlet/shared/motion";

const inflateAsync = promisify(inflate);

/** 5 x 7 glyph rows for printable ASCII 32..126; each row is 5 bits, most significant on the left. */
const GLYPHS: readonly (readonly number[])[] = [
  [0, 0, 0, 0, 0, 0, 0], [4, 4, 4, 4, 4, 0, 4], [10, 10, 10, 0, 0, 0, 0], [10, 10, 31, 10, 31, 10, 10],
  [4, 15, 20, 14, 5, 30, 4], [24, 25, 2, 4, 8, 19, 3], [12, 18, 20, 8, 21, 18, 13], [12, 4, 8, 0, 0, 0, 0],
  [2, 4, 8, 8, 8, 4, 2], [8, 4, 2, 2, 2, 4, 8], [0, 4, 21, 14, 21, 4, 0], [0, 4, 4, 31, 4, 4, 0],
  [0, 0, 0, 0, 12, 4, 8], [0, 0, 0, 31, 0, 0, 0], [0, 0, 0, 0, 0, 12, 12], [0, 1, 2, 4, 8, 16, 0],
  [14, 17, 19, 21, 25, 17, 14], [4, 12, 4, 4, 4, 4, 14], [14, 17, 1, 2, 4, 8, 31], [31, 2, 4, 2, 1, 17, 14],
  [2, 6, 10, 18, 31, 2, 2], [31, 16, 30, 1, 1, 17, 14], [6, 8, 16, 30, 17, 17, 14], [31, 1, 2, 4, 8, 8, 8],
  [14, 17, 17, 14, 17, 17, 14], [14, 17, 17, 15, 1, 2, 12], [0, 12, 12, 0, 12, 12, 0], [0, 12, 12, 0, 12, 4, 8],
  [2, 4, 8, 16, 8, 4, 2], [0, 0, 31, 0, 31, 0, 0], [8, 4, 2, 1, 2, 4, 8], [14, 17, 1, 2, 4, 0, 4],
  [14, 17, 1, 13, 21, 21, 14], [14, 17, 17, 31, 17, 17, 17], [30, 17, 17, 30, 17, 17, 30], [14, 17, 16, 16, 16, 17, 14],
  [28, 18, 17, 17, 17, 18, 28], [31, 16, 16, 30, 16, 16, 31], [31, 16, 16, 30, 16, 16, 16], [14, 17, 16, 23, 17, 17, 15],
  [17, 17, 17, 31, 17, 17, 17], [14, 4, 4, 4, 4, 4, 14], [7, 2, 2, 2, 2, 18, 12], [17, 18, 20, 24, 20, 18, 17],
  [16, 16, 16, 16, 16, 16, 31], [17, 27, 21, 21, 17, 17, 17], [17, 17, 25, 21, 19, 17, 17], [14, 17, 17, 17, 17, 17, 14],
  [30, 17, 17, 30, 16, 16, 16], [14, 17, 17, 17, 21, 18, 13], [30, 17, 17, 30, 20, 18, 17], [15, 16, 16, 14, 1, 1, 30],
  [31, 4, 4, 4, 4, 4, 4], [17, 17, 17, 17, 17, 17, 14], [17, 17, 17, 17, 17, 10, 4], [17, 17, 17, 21, 21, 21, 10],
  [17, 17, 10, 4, 10, 17, 17], [17, 17, 17, 10, 4, 4, 4], [31, 1, 2, 4, 8, 16, 31], [14, 8, 8, 8, 8, 8, 14],
  [0, 16, 8, 4, 2, 1, 0], [14, 2, 2, 2, 2, 2, 14], [4, 10, 17, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 31],
  [8, 4, 2, 0, 0, 0, 0], [0, 0, 14, 1, 15, 17, 15], [16, 16, 22, 25, 17, 17, 30], [0, 0, 14, 16, 16, 17, 14],
  [1, 1, 13, 19, 17, 17, 15], [0, 0, 14, 17, 31, 16, 14], [6, 9, 8, 28, 8, 8, 8], [0, 15, 17, 17, 15, 1, 14],
  [16, 16, 22, 25, 17, 17, 17], [4, 0, 12, 4, 4, 4, 14], [2, 0, 6, 2, 2, 18, 12], [16, 16, 18, 20, 24, 20, 18],
  [12, 4, 4, 4, 4, 4, 14], [0, 0, 26, 21, 21, 17, 17], [0, 0, 22, 25, 17, 17, 17], [0, 0, 14, 17, 17, 17, 14],
  [0, 0, 30, 17, 30, 16, 16], [0, 0, 13, 19, 15, 1, 1], [0, 0, 22, 25, 16, 16, 16], [0, 0, 14, 16, 14, 1, 30],
  [8, 8, 28, 8, 8, 9, 6], [0, 0, 17, 17, 17, 19, 13], [0, 0, 17, 17, 17, 10, 4], [0, 0, 17, 17, 21, 21, 10],
  [0, 0, 17, 10, 4, 10, 17], [0, 17, 17, 17, 15, 1, 14], [0, 0, 31, 2, 4, 8, 31], [2, 4, 4, 8, 4, 4, 2],
  [4, 4, 4, 4, 4, 4, 4], [8, 4, 4, 2, 4, 4, 8], [0, 0, 8, 21, 2, 0, 0],
];

export interface RasterAsset {
  width: number;
  height: number;
  /** RGBA, row-major. */
  rgba: Uint8Array;
}

export interface Canvas {
  width: number;
  height: number;
  data: Uint8Array;
}

function parseColor(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

function blend(canvas: Canvas, x: number, y: number, color: [number, number, number], alpha: number): void {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height || alpha <= 0) return;
  const at = (y * canvas.width + x) * 4;
  const a = Math.min(1, alpha);
  for (let channel = 0; channel < 3; channel += 1) {
    const base = canvas.data[at + channel]!;
    canvas.data[at + channel] = Math.round(base + (color[channel]! - base) * a);
  }
  canvas.data[at + 3] = 255;
}

function fillRect(canvas: Canvas, x: number, y: number, w: number, h: number, hex: string, alpha: number): void {
  const color = parseColor(hex);
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(canvas.width, Math.round(x + w));
  const y1 = Math.min(canvas.height, Math.round(y + h));
  for (let py = y0; py < y1; py += 1) for (let px = x0; px < x1; px += 1) blend(canvas, px, py, color, alpha);
}

function fillEllipse(canvas: Canvas, x: number, y: number, w: number, h: number, hex: string, alpha: number): void {
  const color = parseColor(hex);
  const rx = w / 2;
  const ry = h / 2;
  const cx = x + rx;
  const cy = y + ry;
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(canvas.width, Math.ceil(x + w));
  const y1 = Math.min(canvas.height, Math.ceil(y + h));
  for (let py = y0; py < y1; py += 1)
    for (let px = x0; px < x1; px += 1) {
      let inside = 0;
      for (let sy = 0; sy < 3; sy += 1)
        for (let sx = 0; sx < 3; sx += 1) {
          const dx = (px + (sx + 0.5) / 3 - cx) / rx;
          const dy = (py + (sy + 0.5) / 3 - cy) / ry;
          if (dx * dx + dy * dy <= 1) inside += 1;
        }
      blend(canvas, px, py, color, (inside / 9) * alpha);
    }
}

function drawLine(canvas: Canvas, ax: number, ay: number, bx: number, by: number, hex: string, thickness: number, alpha: number): void {
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay))));
  for (let step = 0; step <= steps; step += 1) {
    const t = step / steps;
    fillRect(canvas, ax + (bx - ax) * t - thickness / 2, ay + (by - ay) * t - thickness / 2, thickness, thickness, hex, alpha);
  }
}

export function glyphFor(character: string): readonly number[] {
  const code = character.charCodeAt(0);
  return GLYPHS[code >= 32 && code <= 126 ? code - 32 : 63 - 32]!;
}

export function textWidth(text: string, scale: number): number {
  const longest = Math.max(0, ...text.split("\n").map((line) => line.length));
  return longest * 6 * scale;
}

function drawText(canvas: Canvas, text: string, x: number, y: number, scale: number, hex: string, alpha: number): void {
  const color = parseColor(hex);
  let line = 0;
  let column = 0;
  for (const character of text) {
    if (character === "\n") {
      line += 1;
      column = 0;
      continue;
    }
    const rows = glyphFor(character);
    for (let row = 0; row < 7; row += 1)
      for (let col = 0; col < 5; col += 1) {
        if (((rows[row]! >> (4 - col)) & 1) === 0) continue;
        const px = x + (column * 6 + col) * scale;
        const py = y + (line * 9 + row) * scale;
        for (let sy = 0; sy < scale; sy += 1)
          for (let sx = 0; sx < scale; sx += 1) blend(canvas, Math.round(px) + sx, Math.round(py) + sy, color, alpha);
      }
    column += 1;
  }
}

function fontScale(fontSize: number): number {
  return Math.max(1, Math.round(fontSize / 8));
}

function drawElement(canvas: Canvas, element: ResolvedElement, assets: ReadonlyMap<string, RasterAsset>): void {
  const w = element.w * element.scale;
  const h = element.h * element.scale;
  const x = element.x + (element.w - w) / 2;
  const y = element.y + (element.h - h) / 2;
  const alpha = element.opacity;
  if (alpha <= 0) return;
  if (element.type === "shape") {
    if (element.shape === "rect") fillRect(canvas, x, y, w, h, element.fill, alpha);
    else fillEllipse(canvas, x, y, w, h, element.fill, alpha);
  } else if (element.type === "text") {
    const scale = Math.max(1, Math.round((fontScale(element.fontSize) * element.scale)));
    const visible = Math.ceil(element.text.length * element.progress);
    const text = Array.from(element.text.slice(0, visible)).map((c) => {
      const code = c.charCodeAt(0);
      return c === "\n" || (code >= 32 && code <= 126 && c.length === 1) ? c : "?";
    }).join("");
    const left = element.align === "center" ? x + (w - textWidth(element.text, scale)) / 2 : x;
    drawText(canvas, text, left, y, scale, element.color, alpha);
  } else if (element.type === "chart") {
    const scaled = { ...element, x, y, w, h };
    const geometry = chartGeometry(scaled);
    const small = fontScale(10);
    if (element.title) drawText(canvas, element.title, x + 8, geometry.titleY, 2, element.textColor, alpha);
    fillRect(canvas, geometry.plot.x, geometry.baselineY, geometry.plot.w, 1, element.textColor, alpha);
    const slot = geometry.plot.w / element.points.length;
    const labelScale = (label: string) => (slot >= 12 * label.length + 4 ? 2 : small);
    if (element.chartType === "bar") {
      for (const bar of geometry.bars) {
        fillRect(canvas, bar.x, bar.y, bar.w, bar.h, element.color, alpha);
        const vs = labelScale(bar.valueText);
        if (element.progress >= 1)
          drawText(canvas, bar.valueText, bar.x + bar.w / 2 - textWidth(bar.valueText, vs) / 2, bar.y - 7 * vs - 4, vs, element.textColor, alpha);
        const ls = labelScale(bar.label);
        drawText(canvas, bar.label, bar.x + bar.w / 2 - textWidth(bar.label, ls) / 2, geometry.plot.y + geometry.plot.h + 6, ls, element.textColor, alpha);
      }
    } else {
      for (let index = 1; index < geometry.line.length; index += 1) {
        const a = geometry.line[index - 1]!;
        const b = geometry.line[index]!;
        drawLine(canvas, a.x, a.y, b.x, b.y, element.color, 2, alpha);
      }
      for (const point of geometry.line) {
        fillRect(canvas, point.x - 2, point.y - 2, 5, 5, element.color, alpha);
        const ls = labelScale(point.label);
        drawText(canvas, point.label, point.x - textWidth(point.label, ls) / 2, geometry.plot.y + geometry.plot.h + 6, ls, element.textColor, alpha);
      }
    }
  } else if (element.type === "image") {
    const asset = assets.get(element.assetId);
    if (!asset) return;
    const fit = Math.min(w / asset.width, h / asset.height);
    const dw = Math.max(1, Math.round(asset.width * fit));
    const dh = Math.max(1, Math.round(asset.height * fit));
    const ox = Math.round(x + (w - dw) / 2);
    const oy = Math.round(y + (h - dh) / 2);
    for (let py = 0; py < dh; py += 1)
      for (let px = 0; px < dw; px += 1) {
        const sx = Math.min(asset.width - 1, Math.floor((px / dw) * asset.width));
        const sy = Math.min(asset.height - 1, Math.floor((py / dh) * asset.height));
        const at = (sy * asset.width + sx) * 4;
        blend(canvas, ox + px, oy + py, [asset.rgba[at]!, asset.rgba[at + 1]!, asset.rgba[at + 2]!], (asset.rgba[at + 3]! / 255) * alpha);
      }
  }
}

export function renderMotionFrame(frame: MotionFrame, assets: ReadonlyMap<string, RasterAsset> = new Map()): Canvas {
  const canvas: Canvas = { width: frame.width, height: frame.height, data: new Uint8Array(frame.width * frame.height * 4) };
  const [r, g, b] = parseColor(frame.background);
  for (let at = 0; at < canvas.data.length; at += 4) {
    canvas.data[at] = r;
    canvas.data[at + 1] = g;
    canvas.data[at + 2] = b;
    canvas.data[at + 3] = 255;
  }
  for (const element of frame.elements) drawElement(canvas, element, assets);
  return canvas;
}

// ---------------------------------------------------------------------------------------------
// PNG (8-bit, non-interlaced; gray, RGB, palette, gray+alpha, RGBA)

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_PIXELS = 4096 * 4096;

export async function decodePng(data: Buffer): Promise<RasterAsset> {
  if (data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("Not a PNG image.");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let palette: Buffer | undefined;
  let alphaTable: Buffer | undefined;
  const parts: Buffer[] = [];
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString("latin1", offset + 4, offset + 8);
    const body = data.subarray(offset + 8, offset + 8 + length);
    if (body.length !== length) throw new Error("Truncated PNG.");
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0) throw new Error("Only 8-bit non-interlaced PNG is supported.");
      colorType = body[9]!;
    } else if (type === "PLTE") palette = Buffer.from(body);
    else if (type === "tRNS") alphaTable = Buffer.from(body);
    else if (type === "IDAT") parts.push(Buffer.from(body));
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  if (!channels || width < 1 || height < 1 || width * height > MAX_PNG_PIXELS) throw new Error("Unsupported PNG.");
  if (colorType === 3 && !palette) throw new Error("PNG palette missing.");
  const raw = await inflateAsync(Buffer.concat(parts), { maxOutputLength: (width * channels + 1) * height + 16 });
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) throw new Error("PNG data is short.");
  const pixels = Buffer.alloc(stride * height);
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * (stride + 1)]!;
    const source = row * (stride + 1) + 1;
    const target = row * stride;
    for (let index = 0; index < stride; index += 1) {
      const left = index >= channels ? pixels[target + index - channels]! : 0;
      const up = row > 0 ? pixels[target - stride + index]! : 0;
      const upLeft = row > 0 && index >= channels ? pixels[target - stride + index - channels]! : 0;
      let value = raw[source + index]!;
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) throw new Error("Bad PNG filter.");
      pixels[target + index] = value & 255;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    const out = index * 4;
    if (colorType === 0) {
      rgba.fill(pixels[index]!, out, out + 3);
      rgba[out + 3] = 255;
    }
    else if (colorType === 2) {
      rgba[out] = pixels[index * 3]!;
      rgba[out + 1] = pixels[index * 3 + 1]!;
      rgba[out + 2] = pixels[index * 3 + 2]!;
      rgba[out + 3] = 255;
    } else if (colorType === 3) {
      const entry = pixels[index]!;
      rgba[out] = palette![entry * 3] ?? 0;
      rgba[out + 1] = palette![entry * 3 + 1] ?? 0;
      rgba[out + 2] = palette![entry * 3 + 2] ?? 0;
      rgba[out + 3] = alphaTable?.[entry] ?? 255;
    } else if (colorType === 4) {
      rgba.fill(pixels[index * 2]!, out, out + 3);
      rgba[out + 3] = pixels[index * 2 + 1]!;
    } else {
      rgba[out] = pixels[index * 4]!;
      rgba[out + 1] = pixels[index * 4 + 1]!;
      rgba[out + 2] = pixels[index * 4 + 2]!;
      rgba[out + 3] = pixels[index * 4 + 3]!;
    }
  }
  return { width, height, rgba };
}
