// Colours and typefaces read from design files, decks, logos and palette files for "Create from
// codebase" (specs/design-mode.md, row 2893). Node only, bounded, and never evaluating the files.
import { inflateSync } from "node:zlib";
import { OfficeArchive } from "@orvlet/shared/office-archive";
import type { DesignSourceFinding } from "@orvlet/shared/design-system-extract";

const MAX_BINARY_BYTES = 4 * 1024 * 1024;
const MAX_COLORS = 12;

function hex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0")).join("")}`;
}

function unique(colors: Array<{ value: string; label?: string }>): Array<{ value: string; label?: string }> {
  const seen = new Set<string>();
  const out: Array<{ value: string; label?: string }> = [];
  for (const color of colors) {
    const key = color.value.toLowerCase();
    if (seen.has(key) || !/^#[0-9a-f]{6}$/u.test(key)) continue;
    seen.add(key);
    out.push({ ...color, value: key });
    if (out.length >= MAX_COLORS) break;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// SVG: fills, strokes and gradient stops.

export function svgColors(content: string): string[] {
  const colors: string[] = [];
  const pattern = /(?:fill|stroke|stop-color|flood-color|color)\s*[:=]\s*["']?\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\))/giu;
  for (const match of content.matchAll(pattern)) {
    const value = match[1]!.toLowerCase();
    if (value === "none" || value === "currentcolor") continue;
    if (/^#[0-9a-f]{3}$/u.test(value)) colors.push(`#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}`);
    else if (/^#[0-9a-f]{6}$/u.test(value)) colors.push(value);
    else if (/^(?:rgb|hsl)/u.test(value)) colors.push(value);
  }
  return colors;
}

// ---------------------------------------------------------------------------------------------
// PNG: an 8-bit non-interlaced decoder, enough to sample a logo's palette.

function unfilter(raw: Uint8Array, width: number, height: number, channels: number): Uint8Array | null {
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) return null;
  const out = new Uint8Array(stride * height);
  let input = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[input++]!;
    const row = y * stride;
    const previous = row - stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[input++]!;
      const left = x >= channels ? out[row + x - channels]! : 0;
      const up = y > 0 ? out[previous + x]! : 0;
      const upLeft = y > 0 && x >= channels ? out[previous + x - channels]! : 0;
      let restored: number;
      switch (filter) {
        case 0: restored = value; break;
        case 1: restored = value + left; break;
        case 2: restored = value + up; break;
        case 3: restored = value + ((left + up) >> 1); break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          restored = value + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
          break;
        }
        default: return null;
      }
      out[row + x] = restored & 0xff;
    }
  }
  return out;
}

export function pngColors(bytes: Uint8Array): { colors: string[]; note?: string } {
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return { colors: [], note: "not a PNG" };
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  const chunks: Uint8Array[] = [];
  while (offset + 8 <= bytes.length) {
    const length = ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    const start = offset + 8;
    const data = bytes.subarray(start, start + length);
    if (type === "IHDR" && length >= 13) {
      width = ((data[0]! << 24) | (data[1]! << 16) | (data[2]! << 8) | data[3]!) >>> 0;
      height = ((data[4]! << 24) | (data[5]! << 16) | (data[6]! << 8) | data[7]!) >>> 0;
      bitDepth = data[8]!;
      colorType = data[9]!;
      interlace = data[12]!;
    } else if (type === "PLTE") palette = data;
    else if (type === "IDAT") chunks.push(data);
    else if (type === "IEND") break;
    offset = start + length + 4;
  }
  if (width === 0 || height === 0) return { colors: [], note: "the PNG header is missing" };
  if (bitDepth !== 8 || interlace !== 0) return { colors: [], note: "only 8-bit non-interlaced PNG palettes are read" };
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(inflateSync(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))), { maxOutputLength: MAX_BINARY_BYTES }));
  } catch {
    return { colors: [], note: "the PNG pixels could not be read" };
  }
  if (colorType === 3 && palette) {
    const pixels = unfilter(raw, width, height, 1);
    if (!pixels) return { colors: [], note: "the PNG rows are incomplete" };
    const counts = new Map<string, number>();
    for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 64))) {
      for (let x = 0; x < width; x += Math.max(1, Math.floor(width / 64))) {
        const index = pixels[y * width + x]! * 3;
        const color = hex(palette[index] ?? 0, palette[index + 1] ?? 0, palette[index + 2] ?? 0);
        counts.set(color, (counts.get(color) ?? 0) + 1);
      }
    }
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([value]) => value);
    return { colors: unique(ranked.map((value) => ({ value }))).map((color) => color.value) };
  }
  if (channels === 0) return { colors: [], note: "unsupported PNG colour type" };
  const pixels = unfilter(raw, width, height, channels);
  if (!pixels) return { colors: [], note: "the PNG rows are incomplete" };
  const counts = new Map<string, number>();
  const stepX = Math.max(1, Math.floor(width / 80));
  const stepY = Math.max(1, Math.floor(height / 80));
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const at = (y * width + x) * channels;
      const alpha = channels === 4 ? pixels[at + 3]! : 255;
      if (alpha < 32) continue;
      const color = hex(pixels[at]!, pixels[at + 1]!, pixels[at + 2]!);
      const r = Number.parseInt(color.slice(1, 3), 16);
      const g = Number.parseInt(color.slice(3, 5), 16);
      const b = Number.parseInt(color.slice(5, 7), 16);
      // Near-white and near-black pixels are usually background and anti-aliasing.
      if (r > 245 && g > 245 && b > 245) continue;
      if (r < 12 && g < 12 && b < 12) continue;
      // Bucket by 8 levels per channel so gradients collapse into a few dominant colours.
      const bucket = hex((r >> 3) << 3, (g >> 3) << 3, (b >> 3) << 3);
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([value]) => value);
  return { colors: unique(ranked.map((value) => ({ value }))).map((color) => color.value).slice(0, 8) };
}

// ---------------------------------------------------------------------------------------------
// Adobe swatches: `.aco` (Photoshop) and `.ase` (Swatch Exchange).

export function acoColors(bytes: Uint8Array): string[] {
  if (bytes.length < 4) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(0) !== 0x0001) return [];
  const count = view.getUint16(2);
  const out: string[] = [];
  let at = 4;
  for (let index = 0; index < count && at + 10 <= bytes.length; index += 1) {
    const space = view.getUint16(at);
    at += 2;
    if (space === 0) {
      out.push(hex(view.getUint16(at) / 257, view.getUint16(at + 2) / 257, view.getUint16(at + 4) / 257));
      at += 8;
    } else if (space === 1) {
      const c = view.getUint16(at) / 65535;
      const m = view.getUint16(at + 2) / 65535;
      const y = view.getUint16(at + 4) / 65535;
      const k = view.getUint16(at + 6) / 65535;
      out.push(hex(255 * (1 - c) * (1 - k), 255 * (1 - m) * (1 - k), 255 * (1 - y) * (1 - k)));
      at += 8;
    } else if (space === 2) {
      out.push(hex(view.getUint16(at) / 257, view.getUint16(at + 2) / 257, view.getUint16(at + 4) / 257));
      at += 8;
    } else {
      out.push(hex(view.getUint16(at) / 257, view.getUint16(at + 2) / 257, view.getUint16(at + 4) / 257));
      at += 8;
    }
  }
  return out;
}

export function aseColors(bytes: Uint8Array): { colors: string[]; names: Array<{ value: string; label?: string }> } {
  if (bytes.length < 12) return { colors: [], names: [] };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  if (signature !== "ASEF") return { colors: [], names: [] };
  const blocks = view.getUint32(8);
  const named: Array<{ value: string; label?: string }> = [];
  const colors: string[] = [];
  let at = 12;
  for (let block = 0; block < blocks && at + 6 <= bytes.length; block += 1) {
    const type = view.getUint16(at);
    at += 2;
    const length = view.getUint32(at);
    at += 4;
    const end = at + length;
    if (end > bytes.length) break;
    if (type === 0x0001 && length >= 2) {
      const nameLength = view.getUint16(at);
      at += 2;
      let label = "";
      for (let index = 0; index < nameLength - 1; index += 1) label += String.fromCharCode(view.getUint16(at + index * 2));
      at += nameLength * 2;
      label = label.replace(/\u0000/gu, "").trim();
      const model = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
      at += 4;
      if (model.startsWith("RGB")) {
        const value = hex(view.getFloat32(at) * 255, view.getFloat32(at + 4) * 255, view.getFloat32(at + 8) * 255);
        colors.push(value);
        named.push({ value, ...(label ? { label } : {}) });
      } else if (model.startsWith("Gray")) {
        const level = view.getFloat32(at) * 255;
        const value = hex(level, level, level);
        colors.push(value);
        named.push({ value, ...(label ? { label } : {}) });
      }
    }
    at = end;
  }
  return { colors, names: named };
}

// ---------------------------------------------------------------------------------------------
// Office/Sketch archives: theme colours and typefaces.

function hexFromUnit(value: number): string {
  return `#${Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, "0")}`;
}

function sketchColors(json: unknown, out: { colors: string[]; fonts: string[] }, depth = 0): void {
  if (depth > 24 || out.colors.length >= MAX_COLORS * 2) return;
  if (Array.isArray(json)) {
    for (const item of json) sketchColors(item, out, depth + 1);
    return;
  }
  if (!json || typeof json !== "object") return;
  const record = json as Record<string, unknown>;
  if (record._class === "color" && typeof record.red === "number" && typeof record.green === "number" && typeof record.blue === "number") {
    const value = `${hexFromUnit(record.red)}${hexFromUnit(record.green).slice(1)}${hexFromUnit(record.blue).slice(1)}`;
    out.colors.push(value);
  }
  if (typeof record.name === "string" && /font/i.test(String(record._class ?? ""))) out.fonts.push(record.name);
  for (const value of Object.values(record)) sketchColors(value, out, depth + 1);
}

export function archiveFinding(path: string, bytes: Uint8Array, kind: DesignSourceFinding["kind"]): DesignSourceFinding {
  try {
    const archive = new OfficeArchive(bytes);
    if (kind === "deck") {
      const theme = archive.read("ppt/theme/theme1.xml") ?? "";
      const colors = [...theme.matchAll(/<a:srgbClr\s+val="([0-9a-f]{6})"/giu)].map((match) => `#${match[1]!.toLowerCase()}`);
      const fonts = [...theme.matchAll(/<a:latin\s+typeface="([^"]+)"/giu)].map((match) => match[1]!.replace(/\+mn-lt|\+mj-lt/gu, "").trim()).filter((font) => font && !/^\+\w+/u.test(font));
      return { path, kind, colors: unique(colors.map((value) => ({ value }))).map((color) => color.value), ...(fonts.length > 0 ? { fonts: [...new Set(fonts)].slice(0, 4) } : {}), note: colors.length > 0 ? undefined : "no theme colours were found in the deck" };
    }
    // A Sketch design file is a ZIP whose page JSON holds its colours and text styles.
    const out = { colors: [] as string[], fonts: [] as string[] };
    for (const name of archive.names().filter((entry) => /^(?:pages|document|meta)\/.*\.json$/u.test(entry)).slice(0, 12)) {
      const text = archive.read(name);
      if (!text) continue;
      try {
        sketchColors(JSON.parse(text), out);
      } catch {
        // A page that is not JSON is skipped.
      }
    }
    return { path, kind, colors: unique(out.colors.map((value) => ({ value }))).map((color) => color.value), ...(out.fonts.length > 0 ? { fonts: [...new Set(out.fonts)].slice(0, 4) } : {}), ...(out.colors.length === 0 ? { note: "no named colours were found in the design file" } : {}) };
  } catch {
    return { path, kind, colors: [], note: "the archive could not be read" };
  }
}

export function binarySourceFinding(path: string, bytes: Uint8Array): DesignSourceFinding {
  const lower = path.toLowerCase();
  if (lower.endsWith(".svg")) return { path, kind: "image", colors: unique(svgColors(new TextDecoder().decode(bytes)).map((value) => ({ value }))).map((color) => color.value) };
  if (lower.endsWith(".png")) {
    const { colors, note } = pngColors(bytes);
    return { path, kind: "image", colors, ...(note ? { note } : {}) };
  }
  if (lower.endsWith(".aco")) return { path, kind: "palette", colors: unique(acoColors(bytes).map((value) => ({ value }))).map((color) => color.value) };
  if (lower.endsWith(".ase")) {
    const { names, colors } = aseColors(bytes);
    return { path, kind: "palette", colors: unique(names.length > 0 ? names : colors.map((value) => ({ value }))).map((color) => color.value) };
  }
  if (lower.endsWith(".pptx") || lower.endsWith(".pptm")) return archiveFinding(path, bytes, "deck");
  if (lower.endsWith(".sketch")) return archiveFinding(path, bytes, "design-file");
  return { path, kind: "image", colors: [], note: "this file type cannot be read for colours" };
}
