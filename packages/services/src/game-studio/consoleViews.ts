// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Decoded debugger views of emulated console video memory (specs/game-engine-mode.md, "Emulator debugger tools",
// row 2880): tiles and the background map from VRAM, the sprites of OAM and the palettes, for the Game Boy (DMG) and
// the Game Boy Advance. Pure: bytes in, RGBA pictures and plain records out. The layouts are the public hardware ones.

export interface ViewImage {
  width: number;
  height: number;
  /** RGBA, row-major. */
  data: Uint8Array;
}

export interface PaletteView {
  name: string;
  /** Hardware register value or first colour offset, for the report. */
  source: string;
  colours: { index: number; rgb: [number, number, number]; shade?: number }[];
}

export interface SpriteView {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  tile: number;
  palette: string;
  flipX: boolean;
  flipY: boolean;
  behindBackground: boolean;
  /** The hardware would draw it: sprites are on, it is not disabled and it overlaps the screen. */
  onScreen: boolean;
  /** Pixels whose colour index is not 0 (index 0 is transparent). */
  opaquePixels: number;
  /** The distinct colours those opaque pixels show, as #rrggbb. */
  colours: string[];
}

export interface TileSheetView {
  image: ViewImage;
  tiles: number;
  /** Tiles with at least one pixel that is not colour index 0. */
  nonBlank: number[];
}

export interface ConsoleVideoState {
  platform: "gb" | "gba";
  displayOn: boolean;
  spritesOn: boolean;
  backgroundOn: boolean;
  screen: { width: number; height: number };
  registers: Record<string, number>;
}

const DMG_SHADES: readonly [number, number, number][] = [
  [0xff, 0xff, 0xff],
  [0xaa, 0xaa, 0xaa],
  [0x55, 0x55, 0x55],
  [0x00, 0x00, 0x00],
];

const hex = (rgb: readonly number[]) => `#${rgb.map((value) => value.toString(16).padStart(2, "0")).join("")}`;

function blank(width: number, height: number, fill: readonly [number, number, number, number] = [0, 0, 0, 0]): ViewImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(fill, i);
  return { width, height, data };
}

function put(image: ViewImage, x: number, y: number, rgb: readonly number[], alpha = 255): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  const at = (y * image.width + x) * 4;
  image.data[at] = rgb[0]!;
  image.data[at + 1] = rgb[1]!;
  image.data[at + 2] = rgb[2]!;
  image.data[at + 3] = alpha;
}

/** Enlarges a picture by a whole factor so small console views are readable. */
export function scaleImage(source: ViewImage, factor: number): ViewImage {
  const out = blank(source.width * factor, source.height * factor);
  for (let y = 0; y < out.height; y += 1) {
    for (let x = 0; x < out.width; x += 1) {
      const from = (Math.floor(y / factor) * source.width + Math.floor(x / factor)) * 4;
      out.data.set(source.data.subarray(from, from + 4), (y * out.width + x) * 4);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Game Boy (DMG)
// ---------------------------------------------------------------------------------------------------------------

export interface GbVideoMemory {
  /** $8000-$9FFF. */
  vram: Uint8Array;
  /** $FE00-$FE9F. */
  oam: Uint8Array;
  /** $FF40-$FF4B: LCDC, STAT, SCY, SCX, LY, LYC, DMA, BGP, OBP0, OBP1, WY, WX. */
  io: Uint8Array;
}

export function gbVideoState(memory: GbVideoMemory): ConsoleVideoState {
  const [lcdc, stat, scy, scx, ly, lyc, , bgp, obp0, obp1, wy, wx] = memory.io;
  return {
    platform: "gb",
    displayOn: (lcdc! & 0x80) !== 0,
    spritesOn: (lcdc! & 0x02) !== 0,
    backgroundOn: (lcdc! & 0x01) !== 0,
    screen: { width: 160, height: 144 },
    registers: { LCDC: lcdc!, STAT: stat!, SCY: scy!, SCX: scx!, LY: ly!, LYC: lyc!, BGP: bgp!, OBP0: obp0!, OBP1: obp1!, WY: wy!, WX: wx! },
  };
}

function gbShades(register: number): number[] {
  return [0, 1, 2, 3].map((index) => (register >> (index * 2)) & 3);
}

export function gbPalettes(memory: GbVideoMemory): PaletteView[] {
  const names: [string, number][] = [
    ["BGP", memory.io[7]!],
    ["OBP0", memory.io[8]!],
    ["OBP1", memory.io[9]!],
  ];
  return names.map(([name, register]) => ({
    name,
    source: `$${register.toString(16).padStart(2, "0")}`,
    colours: gbShades(register).map((shade, index) => ({ index, shade, rgb: DMG_SHADES[shade]! })),
  }));
}

/** Colour index (0-3) of one pixel of a 2bpp tile that starts at `offset` in VRAM. */
function gbTilePixel(vram: Uint8Array, offset: number, x: number, y: number): number {
  const low = vram[offset + y * 2] ?? 0;
  const high = vram[offset + y * 2 + 1] ?? 0;
  const bit = 7 - x;
  return ((low >> bit) & 1) | (((high >> bit) & 1) << 1);
}

/** All 384 tiles of $8000-$97FF, 16 per row. */
export function gbTileSheet(memory: GbVideoMemory): TileSheetView {
  const image = blank(16 * 8, 24 * 8, [255, 255, 255, 255]);
  const nonBlank: number[] = [];
  for (let tile = 0; tile < 384; tile += 1) {
    let used = false;
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        const index = gbTilePixel(memory.vram, tile * 16, x, y);
        if (index !== 0) used = true;
        // The sheet shows the raw index as a shade so tiles stay readable even when the palette is wrong.
        put(image, (tile % 16) * 8 + x, Math.floor(tile / 16) * 8 + y, DMG_SHADES[index]!);
      }
    }
    if (used) nonBlank.push(tile);
  }
  return { image, tiles: 384, nonBlank };
}

/** The 256 x 256 background map as the hardware would draw it, with the visible window outlined. */
export function gbBackground(memory: GbVideoMemory): { image: ViewImage; mapBase: number; tilesUsed: number[] } {
  const lcdc = memory.io[0]!;
  const mapBase = lcdc & 0x08 ? 0x1c00 : 0x1800;
  const unsignedTiles = (lcdc & 0x10) !== 0;
  const shades = gbShades(memory.io[7]!);
  const image = blank(256, 256, [255, 255, 255, 255]);
  const used = new Set<number>();
  for (let row = 0; row < 32; row += 1) {
    for (let column = 0; column < 32; column += 1) {
      const id = memory.vram[mapBase + row * 32 + column]!;
      used.add(id);
      const offset = unsignedTiles ? id * 16 : 0x1000 + ((id << 24) >> 24) * 16;
      for (let y = 0; y < 8; y += 1) {
        for (let x = 0; x < 8; x += 1) put(image, column * 8 + x, row * 8 + y, DMG_SHADES[shades[gbTilePixel(memory.vram, offset, x, y)]!]!);
      }
    }
  }
  const scx = memory.io[3]!;
  const scy = memory.io[2]!;
  for (let i = 0; i < 160; i += 1) {
    put(image, (scx + i) & 255, scy & 255, [255, 0, 0]);
    put(image, (scx + i) & 255, (scy + 143) & 255, [255, 0, 0]);
  }
  for (let i = 0; i < 144; i += 1) {
    put(image, scx & 255, (scy + i) & 255, [255, 0, 0]);
    put(image, (scx + 159) & 255, (scy + i) & 255, [255, 0, 0]);
  }
  return { image, mapBase: 0x8000 + mapBase, tilesUsed: [...used].sort((a, b) => a - b) };
}

/** The 40 OAM entries, and a sheet with each sprite drawn in its own palette (10 per row). */
export function gbSprites(memory: GbVideoMemory): { sprites: SpriteView[]; image: ViewImage } {
  const lcdc = memory.io[0]!;
  const tall = (lcdc & 0x04) !== 0;
  const height = tall ? 16 : 8;
  const spritesOn = (lcdc & 0x82) === 0x82;
  const image = blank(10 * 10, 4 * 18, [224, 224, 240, 255]);
  const sprites: SpriteView[] = [];
  for (let index = 0; index < 40; index += 1) {
    const y = memory.oam[index * 4]! - 16;
    const x = memory.oam[index * 4 + 1]! - 8;
    const tile = tall ? memory.oam[index * 4 + 2]! & 0xfe : memory.oam[index * 4 + 2]!;
    const flags = memory.oam[index * 4 + 3]!;
    const register = flags & 0x10 ? memory.io[9]! : memory.io[8]!;
    const shades = gbShades(register);
    const flipX = (flags & 0x20) !== 0;
    const flipY = (flags & 0x40) !== 0;
    let opaque = 0;
    const colours = new Set<string>();
    for (let py = 0; py < height; py += 1) {
      for (let px = 0; px < 8; px += 1) {
        const sy = flipY ? height - 1 - py : py;
        const sx = flipX ? 7 - px : px;
        const colour = gbTilePixel(memory.vram, tile * 16, sx, sy);
        if (colour === 0) continue;
        opaque += 1;
        const rgb = DMG_SHADES[shades[colour]!]!;
        colours.add(hex(rgb));
        put(image, (index % 10) * 10 + 1 + px, Math.floor(index / 10) * 18 + 1 + py, rgb);
      }
    }
    sprites.push({
      index,
      x,
      y,
      width: 8,
      height,
      tile,
      palette: flags & 0x10 ? "OBP1" : "OBP0",
      flipX,
      flipY,
      behindBackground: (flags & 0x80) !== 0,
      onScreen: spritesOn && x > -8 && x < 160 && y > -height && y < 144,
      opaquePixels: opaque,
      colours: [...colours].sort(),
    });
  }
  return { sprites, image };
}

// ---------------------------------------------------------------------------------------------------------------
// Game Boy Advance
// ---------------------------------------------------------------------------------------------------------------

export interface GbaVideoMemory {
  /** $05000000, 1 KiB: 256 background then 256 sprite colours, 15-bit BGR. */
  palette: Uint8Array;
  /** $06000000, 96 KiB. */
  vram: Uint8Array;
  /** $07000000, 1 KiB. */
  oam: Uint8Array;
  /** $04000000-$0400000F: DISPCNT .. BG3CNT. */
  io: Uint8Array;
}

const u16 = (bytes: Uint8Array, offset: number) => (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);

function gbaColour(memory: GbaVideoMemory, index: number): [number, number, number] {
  const value = u16(memory.palette, index * 2);
  const expand = (five: number) => (five << 3) | (five >> 2);
  return [expand(value & 31), expand((value >> 5) & 31), expand((value >> 10) & 31)];
}

export function gbaVideoState(memory: GbaVideoMemory): ConsoleVideoState {
  const dispcnt = u16(memory.io, 0);
  return {
    platform: "gba",
    displayOn: (dispcnt & 0x80) === 0,
    spritesOn: (dispcnt & 0x1000) !== 0,
    backgroundOn: (dispcnt & 0x0f00) !== 0,
    screen: { width: 240, height: 160 },
    registers: { DISPCNT: dispcnt, DISPSTAT: u16(memory.io, 4), VCOUNT: u16(memory.io, 6), BG0CNT: u16(memory.io, 8), BG1CNT: u16(memory.io, 10), BG2CNT: u16(memory.io, 12), BG3CNT: u16(memory.io, 14) },
  };
}

/** The 32 sixteen-colour palettes (16 background, 16 sprite). */
export function gbaPalettes(memory: GbaVideoMemory): PaletteView[] {
  const out: PaletteView[] = [];
  for (let bank = 0; bank < 32; bank += 1) {
    out.push({
      name: bank < 16 ? `BG${bank}` : `OBJ${bank - 16}`,
      source: `$${(0x05000000 + bank * 32).toString(16)}`,
      colours: Array.from({ length: 16 }, (_, index) => ({ index, rgb: gbaColour(memory, bank * 16 + index) })),
    });
  }
  return out;
}

function gbaTilePixel(vram: Uint8Array, offset: number, x: number, y: number, eightBit: boolean): number {
  if (eightBit) return vram[offset + y * 8 + x] ?? 0;
  const byte = vram[offset + y * 4 + (x >> 1)] ?? 0;
  return x & 1 ? byte >> 4 : byte & 15;
}

/** The first 512 four-bit tiles of one character block (0-3 background, 4-5 sprites), 32 per row. */
export function gbaTileSheet(memory: GbaVideoMemory, block: number): TileSheetView {
  const base = block * 0x4000;
  const sprite = block >= 4;
  const image = blank(32 * 8, 16 * 8, [0, 0, 0, 255]);
  const nonBlank: number[] = [];
  for (let tile = 0; tile < 512; tile += 1) {
    let used = false;
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        const index = gbaTilePixel(memory.vram, base + tile * 32, x, y, false);
        if (index !== 0) used = true;
        put(image, (tile % 32) * 8 + x, Math.floor(tile / 32) * 8 + y, gbaColour(memory, (sprite ? 256 : 0) + index));
      }
    }
    if (used) nonBlank.push(tile);
  }
  return { image, tiles: 512, nonBlank };
}

const GBA_SPRITE_SIZES: readonly (readonly [number, number])[][] = [
  [[8, 8], [16, 16], [32, 32], [64, 64]],
  [[16, 8], [32, 8], [32, 16], [64, 32]],
  [[8, 16], [8, 32], [16, 32], [32, 64]],
  [[8, 8], [8, 8], [8, 8], [8, 8]],
];

/** The 128 OAM entries, and a sheet with the first 32 enabled sprites drawn in their palettes. */
export function gbaSprites(memory: GbaVideoMemory): { sprites: SpriteView[]; image: ViewImage } {
  const dispcnt = u16(memory.io, 0);
  const spritesOn = (dispcnt & 0x1000) !== 0 && (dispcnt & 0x80) === 0;
  const oneDimensional = (dispcnt & 0x40) !== 0;
  const image = blank(8 * 66, 4 * 66, [32, 32, 48, 255]);
  const sprites: SpriteView[] = [];
  let drawn = 0;
  for (let index = 0; index < 128; index += 1) {
    const attr0 = u16(memory.oam, index * 8);
    const attr1 = u16(memory.oam, index * 8 + 2);
    const attr2 = u16(memory.oam, index * 8 + 4);
    const affine = (attr0 & 0x100) !== 0;
    const disabled = !affine && (attr0 & 0x200) !== 0;
    const eightBit = (attr0 & 0x2000) !== 0;
    const [width, height] = GBA_SPRITE_SIZES[attr0 >> 14]![attr1 >> 14]!;
    let y = attr0 & 0xff;
    if (y >= 160) y -= 256;
    let x = attr1 & 0x1ff;
    if (x >= 240) x -= 512;
    const tile = attr2 & 0x3ff;
    const bank = attr2 >> 12;
    const flipX = !affine && (attr1 & 0x1000) !== 0;
    const flipY = !affine && (attr1 & 0x2000) !== 0;
    let opaque = 0;
    const colours = new Set<string>();
    const show = !disabled && drawn < 32;
    for (let py = 0; py < height; py += 1) {
      for (let px = 0; px < width; px += 1) {
        const sx = flipX ? width - 1 - px : px;
        const sy = flipY ? height - 1 - py : py;
        const tilesPerRow = oneDimensional ? width / 8 : 32;
        const step = eightBit ? 2 : 1;
        const tileIndex = tile + (sy >> 3) * tilesPerRow * (oneDimensional ? step : 1) + (sx >> 3) * step;
        const colour = gbaTilePixel(memory.vram, 0x10000 + (tileIndex & 0x3ff) * 32, sx & 7, sy & 7, eightBit);
        if (colour === 0) continue;
        opaque += 1;
        const rgb = gbaColour(memory, 256 + (eightBit ? colour : bank * 16 + colour));
        colours.add(hex(rgb));
        if (show) put(image, (drawn % 8) * 66 + 1 + px, Math.floor(drawn / 8) * 66 + 1 + py, rgb);
      }
    }
    if (show) drawn += 1;
    sprites.push({
      index,
      x,
      y,
      width,
      height,
      tile,
      palette: eightBit ? "OBJ 256-colour" : `OBJ${bank}`,
      flipX,
      flipY,
      behindBackground: ((attr2 >> 10) & 3) === 3,
      onScreen: spritesOn && !disabled && x > -width && x < 240 && y > -height && y < 160,
      opaquePixels: opaque,
      colours: [...colours].sort().slice(0, 16),
    });
  }
  return { sprites, image };
}

/** A strip of colour swatches, one row per palette. */
export function paletteImage(palettes: readonly PaletteView[], swatch = 12): ViewImage {
  const columns = Math.max(1, ...palettes.map((palette) => palette.colours.length));
  const image = blank(columns * swatch, palettes.length * swatch, [0, 0, 0, 255]);
  palettes.forEach((palette, row) => {
    palette.colours.forEach((colour, column) => {
      for (let y = 1; y < swatch; y += 1) for (let x = 1; x < swatch; x += 1) put(image, column * swatch + x, row * swatch + y, colour.rgb);
    });
  });
  return image;
}
