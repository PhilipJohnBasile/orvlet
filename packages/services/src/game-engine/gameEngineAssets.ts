// SPDX-License-Identifier: Apache-2.0
/* eslint-disable max-lines -- the local pixel-art model, palette quantisation and PNG codec are one dependency-free generator. */
// Copyright 2026 Orvlet contributors.
// Original generated art for a game project (specs/game-engine-mode.md, row 2874). The default
// generator is a deterministic local pixel-art model: a seeded shape grammar draws every sprite,
// tile and background into one RGBA atlas and quantises it to the target's real palette. It never
// reads an external image, so the output is original and the constraint checker can admit it.
import { deflateSync, inflateSync } from "node:zlib";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  defaultGameLevel,
  gameAssetManifestSchema,
  gameLevelSchema,
  hardwareProfile,
  type GameAssetManifest,
  type GameHardwareProfile,
  type GameLevel,
} from "@orvlet/shared/game-engine-mode";
import { actualColours, fitColourBudget, groupPalettes, quantiseToProfile, verifyAssetLimits } from "../game-studio/consoleAssets.js";

const GB_PALETTE = ["#0f380f", "#306230", "#8bac0f", "#9bbc0f"] as const;

interface PixelImage {
  width: number;
  height: number;
  /** RGBA, row-major. */
  data: Uint8Array;
}

function crc32Bytes(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let index = 0; index < 8; index += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32Bytes(body));
  return Buffer.concat([length, body, crc]);
}

/** 8-bit RGBA, non-interlaced. A tiny local encoder; no third-party image library. */
export function encodeRgbaPng(image: PixelImage): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const stride = image.width * 4;
  const rows = Buffer.alloc(image.height * (stride + 1));
  for (let y = 0; y < image.height; y += 1) {
    rows[y * (stride + 1)] = 0;
    rows.set(image.data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(rows, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Decodes the 8-bit, non-interlaced RGB/RGBA PNGs the local image model returns. */
export function decodePngToRgba(png: Uint8Array): PixelImage {
  const buffer = Buffer.from(png);
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error("The local image model did not return a PNG.");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let bitDepth = 0;
  const data: Buffer[] = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      bitDepth = body[8]!;
      colorType = body[9]!;
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) throw new Error(`The local image model returned an unsupported PNG (depth ${bitDepth}, colour type ${colorType}).`);
    } else if (type === "IDAT") {
      data.push(body);
    }
    offset += 12 + length;
  }
  if (!width || !height || data.length === 0) throw new Error("The local image model returned an empty PNG.");
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[y * (stride + 1) + 1 + x]!;
      const a = x >= bpp ? out[y * stride + x - bpp]! : 0;
      const b = y > 0 ? out[(y - 1) * stride + x]! : 0;
      const c = x >= bpp && y > 0 ? out[(y - 1) * stride + x - bpp]! : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      out[y * stride + x] = (value + [0, a, b, (a + b) >> 1, paeth][filter]!) & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    rgba[pixel * 4] = out[pixel * bpp]!;
    rgba[pixel * 4 + 1] = out[pixel * bpp + 1]!;
    rgba[pixel * 4 + 2] = out[pixel * bpp + 2]!;
    rgba[pixel * 4 + 3] = bpp === 4 ? out[pixel * bpp + 3]! : 255;
  }
  return { width, height, data: rgba };
}

/** Nearest-neighbour crop/scale of a model image into the small sprite cell the target allows. */
export function resizeRgba(source: PixelImage, width: number, height: number): PixelImage {
  const image = blank(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(source.width - 1, Math.floor((x / width) * source.width));
      const sy = Math.min(source.height - 1, Math.floor((y / height) * source.height));
      const offset = (sy * source.width + sx) * 4;
      image.data.set(source.data.subarray(offset, offset + 4), (y * width + x) * 4);
    }
  }
  return image;
}

function rgb(value: string): [number, number, number] {
  const parsed = Number.parseInt(value.replace("#", ""), 16);
  return [(parsed >> 16) & 255, (parsed >> 8) & 255, parsed & 255];
}

function blank(width: number, height: number): PixelImage {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

function setPixel(image: PixelImage, x: number, y: number, color: string): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  const [r, g, b] = rgb(color);
  const offset = (y * image.width + x) * 4;
  image.data[offset] = r;
  image.data[offset + 1] = g;
  image.data[offset + 2] = b;
  image.data[offset + 3] = 255;
}

function rect(image: PixelImage, x: number, y: number, w: number, h: number, color: string): void {
  for (let py = y; py < y + h; py += 1) for (let px = x; px < x + w; px += 1) setPixel(image, px, py, color);
}

function paste(target: PixelImage, source: PixelImage, x: number, y: number): void {
  for (let py = 0; py < source.height; py += 1) {
    for (let px = 0; px < source.width; px += 1) {
      const offset = (py * source.width + px) * 4;
      if (source.data[offset + 3] === 0) continue;
      const at = ((y + py) * target.width + (x + px)) * 4;
      target.data.set(source.data.subarray(offset, offset + 4), at);
    }
  }
}

/** Draws a small string pixel map; digits are palette indices, `.` is transparent. */
function fromMap(rows: readonly string[], palette: readonly string[]): PixelImage {
  const width = Math.max(...rows.map((row) => row.length));
  const image = blank(width, rows.length);
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      const cell = row[x]!;
      if (cell === ".") continue;
      const index = Number.parseInt(cell, 10);
      setPixel(image, x, y, palette[index] ?? palette[palette.length - 1]!);
    }
  });
  return image;
}

function playerSprite(tile: number, palette: readonly string[], frame: number): PixelImage {
  if (tile === 8) {
    const idle = [
      "..3333..",
      ".322223.",
      ".321123.",
      ".322223.",
      "..3333..",
      "..2222..",
      ".222222.",
      "2.2222.2",
      "2.2222.2",
      "..2222..",
      "..2222..",
      "..2..2..",
      "..2..2..",
      ".22..22.",
      ".2....2.",
      "33....33",
    ];
    const walk = [
      "..3333..",
      ".322223.",
      ".321123.",
      ".322223.",
      "..3333..",
      "..2222..",
      ".222222.",
      "2.2222.2",
      "2.2222.2",
      "..2222..",
      "..2222..",
      "..2222..",
      ".22..22.",
      "22....22",
      "2......2",
      "3......3",
    ];
    return fromMap(frame === 0 ? idle : walk, palette);
  }
  const idle = [
    "....33333333....",
    "...3222222223...",
    "..322211112223..",
    "..322111111223..",
    "..322211112223..",
    "...3222222223...",
    "....33333333....",
    "...2222222222...",
    "..222222222222..",
    ".22222222222222.",
    ".2.2222222222.2.",
    ".2.2222222222.2.",
    "...2222222222...",
    "...2222222222...",
    "...222....222...",
    "...222....222...",
    "...22......22...",
    "..222......222..",
    "..22........22..",
    ".222........222.",
    ".22..........22.",
    "333..........333",
    "333..........333",
  ];
  const walk = idle.map((row, index) => (index > 19 ? row.replace(/\./gu, "3") : row));
  return fromMap(frame === 0 ? idle : walk, palette);
}

function gemSprite(tile: number, palette: readonly string[]): PixelImage {
  if (tile === 8) {
    return fromMap(["..33..", ".3223.", "321123", "321123", ".3223.", "..33.."], palette);
  }
  return fromMap(
    [
      ".....3333.....",
      "...33222233...",
      "..3321112233..",
      ".332111112233.",
      "33211111112233",
      "33211111112233",
      ".332111112233.",
      "..3321112233..",
      "...33222233...",
      ".....3333.....",
    ],
    palette,
  );
}

function goalSprite(tile: number, palette: readonly string[]): PixelImage {
  if (tile === 8) return fromMap(["3333....", "3223....", "3333....", "..2.....", "..2.....", "..2.....", "..2.....", "33333333"], palette);
  return fromMap(
    [
      "333333........",
      "322223........",
      "322223........",
      "333333........",
      "..22..........",
      "..22..........",
      "..22..........",
      "..22..........",
      "..22..........",
      "..22..........",
      "..22..........",
      "..22..........",
      "..22..........",
      "..22..........",
      "..22..........",
      "33333333333333",
      "32222222222223",
      "33333333333333",
    ],
    palette,
  );
}

function tileSprite(kind: "ground" | "brick" | "spike" | "goal", tile: number, palette: readonly string[], seed: number): PixelImage {
  const image = blank(tile, tile);
  const [dark, mid, light] = [palette[0]!, palette[1]!, palette[2]!];
  if (kind === "ground") {
    rect(image, 0, 0, tile, tile, mid);
    rect(image, 0, 0, tile, Math.max(1, tile / 4), light);
    for (let x = 0; x < tile; x += 2) setPixel(image, x, tile - 2, dark);
    for (let x = 1; x < tile; x += 4) setPixel(image, x, tile - 4, dark);
  } else if (kind === "brick") {
    rect(image, 0, 0, tile, tile, dark);
    const rowHeight = Math.max(2, Math.floor(tile / 2));
    for (let row = 0; row < 2; row += 1) {
      rect(image, 1, row * rowHeight + 1, tile - 2, rowHeight - 2, mid);
      setPixel(image, (row * 3 + seed) % tile, row * rowHeight + 1, light);
    }
  } else if (kind === "spike") {
    for (let x = 0; x < tile; x += 1) {
      const height = Math.max(2, Math.round((Math.abs((x % (tile / 2)) - tile / 4) / (tile / 4)) * (tile - 2)) + 2);
      rect(image, x, tile - height, 1, height, x % 2 === 0 ? light : mid);
    }
    rect(image, 0, tile - 1, tile, 1, dark);
  } else {
    rect(image, 0, 0, tile, tile, dark);
    rect(image, 1, 1, tile - 2, tile - 2, mid);
    rect(image, 2, 2, tile - 4, tile - 4, light);
    if (tile >= 8) rect(image, 3, 3, tile - 6, tile - 6, mid);
  }
  return image;
}

function backgroundTile(tile: number, palette: readonly string[], kind: "sky" | "hill", seed: number): PixelImage {
  const image = blank(tile, tile);
  const [, , light] = [palette[0]!, palette[1]!, palette[2]!];
  if (kind === "sky") {
    rect(image, 0, 0, tile, tile, palette[0]!);
    for (let index = 0; index < Math.max(1, Math.floor(tile / 4)); index += 1) {
      setPixel(image, (seed + index * 3) % tile, (seed * 2 + index * 5) % tile, light);
    }
  } else {
    rect(image, 0, 0, tile, tile, palette[0]!);
    const base = tile - 1;
    for (let x = 0; x < tile; x += 1) {
      const height = Math.max(1, Math.round((Math.sin((x + seed) / Math.max(1, tile / 4)) + 1) * (tile / 3)));
      rect(image, x, base - height, 1, height, palette[1]!);
    }
  }
  return image;
}

function paletteFor(profileId: string, seed: number): readonly string[] {
  if (profileId === "gameboy-dmg") return GB_PALETTE;
  const shift = (seed % 5) * 18;
  return [
    `#${Math.min(255, 12 + shift).toString(16).padStart(2, "0")}1626`,
    `#${Math.min(255, 42 + shift).toString(16).padStart(2, "0")}4a6b`,
    `#${Math.min(255, 132 + shift).toString(16).padStart(2, "0")}b06b`,
    `#${Math.min(255, 236).toString(16).padStart(2, "0")}e8b0`,
    "#f7f7f7",
    "#2b1b3d",
    "#7d3c98",
    "#f4d35e",
    "#3fa34d",
    "#c44536",
    "#1d7874",
    "#e8f1f2",
    "#5c4d7d",
    "#b8b42d",
    "#4e8098",
    "#a4303f",
  ] as const;
}

export interface GeneratedAssets {
  manifest: GameAssetManifest;
  files: string[];
}

function put(target: PixelImage, source: PixelImage, x: number, y: number, entries: GameAssetManifest["atlas"]["entries"], id: string): void {
  paste(target, source, x, y);
  entries.push({ id, x, y, w: source.width, h: source.height });
}

/**
 * Builds the atlas and writes `assets/atlas.png` and `assets/assets.json`. With
 * `source: "engine-image-model"` a caller-supplied painter replaces the procedural pixels, but the
 * same palette quantisation and limit checks still apply.
 */
export async function generateGameAssets(root: string, params: { profile: GameHardwareProfile; seed: number; source?: "procedural-local" | "engine-image-model"; painter?: (prompt: string, width: number, height: number) => Promise<Uint8Array> }): Promise<GeneratedAssets> {
  const profile = params.profile;
  const tile = profile.tilePixels;
  const palette = paletteFor(profile.id, params.seed);
  const spriteHeight = tile * 2;
  const atlas = blank(256, 128);
  const entries: GameAssetManifest["atlas"]["entries"] = [];
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  const place = (id: string, image: PixelImage) => {
    if (cursorX + image.width > atlas.width) {
      cursorX = 0;
      cursorY += rowHeight;
      rowHeight = 0;
    }
    put(atlas, image, cursorX, cursorY, entries, id);
    cursorX += image.width;
    rowHeight = Math.max(rowHeight, image.height);
  };
  const painter = params.painter;
  const art = async (prompt: string, width: number, height: number): Promise<PixelImage> => {
    if (!painter) return blank(width, height);
    const bytes = await painter(prompt, width, height);
    if (bytes.length !== width * height * 4) throw new Error(`The local image model returned ${bytes.length} RGBA bytes for ${width}x${height}; the target needs ${width * height * 4}.`);
    return { width, height, data: bytes };
  };
  // Palettes the scene declares. The procedural route declares its generator palette; the
  // image-model route declares the hardware palettes its actual pixels were grouped into.
  let declaredPalettes: { id: string; colors: readonly string[] }[] = [{ id: "generated", colors: palette.slice(0, Math.max(1, profile.colorsPerPalette)) }];
  if (painter) {
    // A real local model paints each element; it is then quantised to the target's master
    // palette with the per-tile colour cap, and the import checker re-reads the actual pixels.
    const quantise = (image: PixelImage): PixelImage => {
      quantiseToProfile(image, profile);
      const check = verifyAssetLimits(image, profile);
      const tileFaults = check.violations.filter((violation) => violation.rule !== "total-colours");
      if (tileFaults.length > 0) throw new Error(`The quantised art breaks the ${profile.label} limits: ${tileFaults[0]!.message}`);
      return image;
    };
    for (const frame of [0, 1]) place(`player-${frame}`, quantise(await art(`original 2D pixel-art platformer hero, frame ${frame}, ${tile}x${spriteHeight}, flat colours`, tile, spriteHeight)));
    place("gem", quantise(await art(`original 2D pixel-art gem, ${tile}x${tile}, flat colours`, tile, tile)));
    place("goal", quantise(await art(`original 2D pixel-art level goal flag, ${tile}x${spriteHeight}, flat colours`, tile, spriteHeight)));
    for (const kind of ["ground", "brick", "spike", "goal"] as const) place(`tile-${kind}`, quantise(await art(`original seamless 2D pixel-art ${kind} tile, ${tile}x${tile}, flat colours`, tile, tile)));
    for (const kind of ["sky", "hill"] as const) place(`bg-${kind}`, quantise(await art(`original seamless 2D pixel-art ${kind} background tile, ${tile}x${tile}, flat colours`, tile, tile)));
    // The whole set must also fit the palette budget; then declare the palettes actually used.
    fitColourBudget(atlas, profile);
    declaredPalettes = groupPalettes(actualColours(atlas), profile).map((colors, index) => ({ id: index === 0 ? "generated" : `generated-${index}`, colors }));
  } else {
    place("player-0", playerSprite(tile, palette, 0));
    place("player-1", playerSprite(tile, palette, 1));
    place("gem", gemSprite(tile, palette));
    place("goal", goalSprite(tile, palette));
    for (const kind of ["ground", "brick", "spike", "goal"] as const) place(`tile-${kind}`, tileSprite(kind, tile, palette, params.seed));
    for (const kind of ["sky", "hill"] as const) place(`bg-${kind}`, backgroundTile(tile, palette, kind, params.seed));
  }
  const manifest: GameAssetManifest = {
    version: 1,
    generator: painter ? "Orvlet Engine local image model, quantised to the target palette" : "Orvlet local procedural pixel-art model (seeded shape grammar)",
    source: painter ? "engine-image-model" : "procedural-local",
    tileSize: tile,
    palette: [...declaredPalettes[0]!.colors],
    atlas: { asset: "assets/atlas.png", width: atlas.width, height: atlas.height, entries },
    createdAt: new Date().toISOString(),
  };
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "assets/atlas.png"), encodeRgbaPng(atlas));
  await writeFile(join(root, "assets/assets.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const existing = await readFile(join(root, "assets/levels/level-1.json"), "utf8").catch(() => null);
  let level: GameLevel = defaultGameLevel(tile);
  if (existing) {
    const parsed = gameLevelSchema.safeParse(JSON.parse(existing));
    if (parsed.success && parsed.data.tileSize === tile) level = parsed.data;
  }
  await mkdir(join(root, "assets/levels"), { recursive: true });
  if (!existing || level.tileSize !== tile) await writeFile(join(root, "assets/levels/level-1.json"), `${JSON.stringify(level, null, 2)}\n`);
  const scene = {
    version: 1,
    frames: [
      {
        id: "idle",
        sprites: [
          { id: "background", asset: "assets/atlas.png", x: 0, y: 0, w: 320, h: 180, palette: "generated" },
          { id: "player", asset: "assets/atlas.png", x: level.spawn.x, y: level.spawn.y, w: tile, h: spriteHeight, palette: "generated" },
          ...level.gems.slice(0, 5).map((gem) => ({ id: gem.id, asset: "assets/atlas.png", x: gem.x, y: gem.y, w: tile, h: tile, palette: "generated" })),
          { id: "goal", asset: "assets/atlas.png", x: level.goal.x, y: level.goal.y, w: tile, h: spriteHeight, palette: "generated" },
        ],
      },
    ],
    palettes: declaredPalettes.map((entry) => ({ id: entry.id, colors: [...entry.colors] })),
    tiles: [{ asset: "assets/atlas.png", tiles: entries.length, bytesPerTile: Math.ceil((tile * tile) / 2) }],
    rom: { mapper: profile.mappers[0]?.id ?? "none", bytes: 22528 },
  };
  await writeFile(join(root, "assets/scene.json"), `${JSON.stringify(scene, null, 2)}\n`);
  const parsed = gameAssetManifestSchema.parse(manifest);
  return { manifest: parsed, files: ["assets/atlas.png", "assets/assets.json", "assets/scene.json", "assets/levels/level-1.json"] };
}

/** Reads the generated atlas manifest, or null when a project has only the old scene manifest. */
export async function readGameAssets(root: string): Promise<GameAssetManifest | null> {
  const raw = await readFile(join(root, "assets/assets.json"), "utf8").catch(() => null);
  if (!raw) return null;
  return gameAssetManifestSchema.safeParse(JSON.parse(raw)).data ?? null;
}

export function assetTileSize(profileId: string): number {
  return hardwareProfile(profileId).tilePixels;
}
