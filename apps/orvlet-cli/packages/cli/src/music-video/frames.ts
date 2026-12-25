// Overlay frames for the music-video renderer: reserved top/bottom marker strips plus shot and lyric
// text drawn with the built-in bitmap font. Output is a PNG with transparency.
import { deflateSync } from "node:zlib";
import { drawBitmapText, GLYPH_HEIGHT, GLYPH_WIDTH } from "./bitmap-font.js";

export interface OverlayOptions {
  readonly width: number;
  readonly height: number;
  readonly label: string;
  readonly lyric: string | undefined;
  /** Index of the active lyric line; its parity picks the strip brightness so line changes show. */
  readonly lyricIndex?: number | undefined;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Minimal RGBA PNG encoder (8-bit, no interlace, filter 0). */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

export function stripHeight(height: number): number {
  return Math.max(8, Math.round(height / 15));
}

function wrap(text: string, maxChars: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/)) {
    if (word === "") continue;
    if (current !== "" && current.length + 1 + word.length > maxChars) {
      lines.push(current);
      current = word;
    } else current = current === "" ? word : `${current} ${word}`;
  }
  if (current !== "") lines.push(current);
  return lines.slice(0, 4);
}

/** Gray level classes of the bottom strip: 0 none, 1 odd lines, 2 even lines. */
export function lyricStripLevel(index: number | undefined): 0 | 1 | 2 {
  return index === undefined ? 0 : index % 2 === 0 ? 1 : 2;
}

export function overlayPng({ width, height, label, lyric, lyricIndex }: OverlayOptions): Buffer {
  const data = new Uint8Array(width * height * 4);
  const set = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const at = (y * width + x) * 4;
    data[at] = r;
    data[at + 1] = g;
    data[at + 2] = b;
    data[at + 3] = a;
  };
  const rect = (x: number, y: number, w: number, h: number, r: number, g: number, b: number, a: number) => {
    for (let yy = y; yy < y + h; yy += 1) for (let xx = x; xx < x + w; xx += 1) set(xx, yy, r, g, b, a);
  };
  const strip = stripHeight(height);
  rect(0, 0, width, strip, 0, 0, 0, 255);
  // Bottom strip: black without a lyric, green with one, light green on alternate lines.
  const level = lyricStripLevel(lyricIndex);
  if (level === 0) rect(0, height - strip, width, strip, 0, 0, 0, 255);
  else if (level === 1) rect(0, height - strip, width, strip, 0, 200, 0, 255);
  else rect(0, height - strip, width, strip, 140, 255, 140, 255);
  const scale = Math.max(2, Math.round(width / 213));
  const text = (value: string, x: number, y: number, s: number) =>
    drawBitmapText(value, x, y, s, (px, py) => set(px, py, 255, 255, 255, 255));
  const labelScale = Math.max(1, scale - 1);
  const labelWidth = label.length * GLYPH_WIDTH * labelScale + 8;
  rect(4, strip + 4, labelWidth, GLYPH_HEIGHT * labelScale + 8, 0, 0, 0, 200);
  text(label, 8, strip + 8, labelScale);
  if (lyric !== undefined) {
    const maxChars = Math.max(8, Math.floor((width - 24) / (GLYPH_WIDTH * scale)));
    const rows = wrap(lyric, maxChars);
    const rowHeight = (GLYPH_HEIGHT + 3) * scale;
    const top = height - strip - 12 - rows.length * rowHeight;
    rect(8, top - 6, width - 16, rows.length * rowHeight + 12, 0, 0, 0, 200);
    rows.forEach((row, index) => text(row, 16, top + index * rowHeight, scale));
  }
  return encodePng(width, height, data);
}
