// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Original art within real console limits (specs/game-engine-mode.md, "Game tools for the agent",
// row 2874): pixels from a local image model are snapped to the target's master palette and then
// capped per tile, so what imports into the game already respects the hardware — palette, tile
// size and colours per tile. The verifier re-reads the actual pixels (not a manifest's claims)
// and names the exact tile at fault. Master palettes are the consoles' public hardware colours.
import type { GameHardwareProfile } from "@orvlet/shared/game-engine-mode";

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

type Rgb = readonly [number, number, number];

/** The DMG's four greens, darkest first (the same shades the debugger views use). */
export const DMG_MASTER: readonly Rgb[] = [[15, 56, 15], [48, 98, 48], [139, 172, 15], [155, 188, 15]];

/** The NES master palette (54 usable colours of the 2C02). */
export const NES_MASTER: readonly Rgb[] = [
  [84, 84, 84], [0, 30, 116], [8, 16, 144], [48, 0, 136], [68, 0, 100], [92, 0, 48], [84, 4, 0], [60, 24, 0], [32, 42, 0], [8, 58, 0], [0, 64, 0], [0, 60, 0], [0, 50, 60],
  [152, 150, 152], [8, 76, 196], [48, 50, 236], [92, 30, 228], [136, 20, 176], [160, 20, 100], [152, 34, 32], [120, 60, 0], [84, 90, 0], [40, 114, 0], [8, 124, 0], [0, 118, 40], [0, 102, 120],
  [236, 238, 236], [76, 154, 236], [120, 124, 236], [176, 98, 236], [228, 84, 236], [236, 88, 180], [236, 106, 100], [212, 136, 32], [160, 170, 0], [116, 196, 0], [76, 208, 32], [56, 204, 108], [56, 180, 204],
  [236, 238, 236], [168, 204, 236], [188, 188, 236], [212, 178, 236], [236, 174, 236], [236, 174, 212], [236, 180, 176], [228, 196, 144], [204, 210, 120], [180, 222, 120], [168, 226, 144], [152, 226, 180], [160, 214, 228],
];

/** The Commodore 64's fixed sixteen colours. */
export const C64_MASTER: readonly Rgb[] = [
  [0, 0, 0], [255, 255, 255], [136, 0, 0], [170, 255, 238], [204, 68, 204], [0, 204, 85], [0, 0, 170], [238, 238, 119],
  [221, 136, 85], [102, 68, 0], [255, 119, 119], [51, 51, 51], [119, 119, 119], [170, 255, 102], [0, 136, 255], [187, 187, 187],
];

/** Snaps one channel value to `bits` of precision, expanded back to 8 bits the way the DAC shows it. */
function snapChannel(value: number, bits: number): number {
  const levels = (1 << bits) - 1;
  const snapped = Math.round((value / 255) * levels);
  return Math.round((snapped / levels) * 255);
}

function nearest(master: readonly Rgb[], r: number, g: number, b: number): Rgb {
  let best = master[0]!;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const colour of master) {
    const distance = (r - colour[0]) ** 2 + (g - colour[1]) ** 2 + (b - colour[2]) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = colour;
    }
  }
  return best;
}

const MASTER_SETS = new Map<string, Set<string>>();
function masterSet(profileId: GameHardwareProfile["id"]): Set<string> | null {
  const master = profileId === "gameboy-dmg" ? DMG_MASTER : profileId === "nes" ? NES_MASTER : profileId === "c64" ? C64_MASTER : null;
  if (!master) return null;
  let set = MASTER_SETS.get(profileId);
  if (!set) {
    set = new Set(master.map((rgb) => keyOf(rgb)));
    MASTER_SETS.set(profileId, set);
  }
  return set;
}

/** Whether a colour is exactly one the target can show (list palettes) or survives its DAC snap. */
export function isMasterColour(profileId: GameHardwareProfile["id"], rgb: Rgb): boolean {
  const set = masterSet(profileId);
  if (set) return set.has(keyOf(rgb));
  const snapped = masterColour(profileId, rgb[0], rgb[1], rgb[2]);
  return keyOf(snapped) === keyOf(rgb);
}

/** The hardware colour a target would show for an arbitrary RGB pixel, before per-tile caps. */
export function masterColour(profileId: GameHardwareProfile["id"], r: number, g: number, b: number): Rgb {
  switch (profileId) {
    case "gameboy-dmg": {
      const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
      return DMG_MASTER[Math.min(3, Math.floor(luminance / 64))]!;
    }
    case "nes": return nearest(NES_MASTER, r, g, b);
    case "c64": return nearest(C64_MASTER, r, g, b);
    case "snes": return [snapChannel(r, 5), snapChannel(g, 5), snapChannel(b, 5)];
    case "genesis": return [snapChannel(r, 3), snapChannel(g, 3), snapChannel(b, 3)];
    case "none": return [r, g, b];
  }
}

const keyOf = (rgb: Rgb): string => `${rgb[0]},${rgb[1]},${rgb[2]}`;

/**
 * Quantises in place to the profile's real limits: master-palette colours only, alpha cut to
 * opaque/transparent, and at most `colorsPerPalette - 1` opaque colours in any one tile cell
 * (the remaining slot is the shared backdrop/transparent colour, as on the hardware). Tiles that
 * lose colours have their rarest colours remapped to the nearest kept one.
 */
export function quantiseToProfile(image: RgbaImage, profile: GameHardwareProfile): RgbaImage {
  const tile = profile.tilePixels;
  for (let offset = 0; offset < image.data.length; offset += 4) {
    if (image.data[offset + 3]! <= 96) {
      image.data[offset + 3] = 0;
      continue;
    }
    const [r, g, b] = masterColour(profile.id, image.data[offset]!, image.data[offset + 1]!, image.data[offset + 2]!);
    image.data.set([r, g, b, 255], offset);
  }
  const perTile = Math.max(1, profile.colorsPerPalette - 1);
  for (let tileY = 0; tileY < image.height; tileY += tile) {
    for (let tileX = 0; tileX < image.width; tileX += tile) {
      const counts = new Map<string, { rgb: Rgb; count: number }>();
      for (let y = tileY; y < Math.min(tileY + tile, image.height); y += 1) {
        for (let x = tileX; x < Math.min(tileX + tile, image.width); x += 1) {
          const at = (y * image.width + x) * 4;
          if (image.data[at + 3] === 0) continue;
          const rgb: Rgb = [image.data[at]!, image.data[at + 1]!, image.data[at + 2]!];
          const entry = counts.get(keyOf(rgb));
          if (entry) entry.count += 1;
          else counts.set(keyOf(rgb), { rgb, count: 1 });
        }
      }
      if (counts.size <= perTile) continue;
      const kept = [...counts.values()].sort((a, b) => b.count - a.count).slice(0, perTile).map((entry) => entry.rgb);
      for (let y = tileY; y < Math.min(tileY + tile, image.height); y += 1) {
        for (let x = tileX; x < Math.min(tileX + tile, image.width); x += 1) {
          const at = (y * image.width + x) * 4;
          if (image.data[at + 3] === 0) continue;
          const [r, g, b] = nearest(kept, image.data[at]!, image.data[at + 1]!, image.data[at + 2]!);
          image.data.set([r, g, b, 255], at);
        }
      }
    }
  }
  return image;
}

/** Colours the whole set may use: one shared colour plus each palette's own colours. */
export function colourBudget(profile: GameHardwareProfile): number {
  return profile.id === "none" ? Number.POSITIVE_INFINITY : (profile.colorsPerPalette - 1) * profile.maxPalettes + 1;
}

/** Distinct opaque colours in the image, most frequent first. */
export function actualColours(image: RgbaImage): Rgb[] {
  const counts = new Map<string, { rgb: Rgb; count: number }>();
  for (let at = 0; at < image.data.length; at += 4) {
    if (image.data[at + 3] === 0) continue;
    const rgb: Rgb = [image.data[at]!, image.data[at + 1]!, image.data[at + 2]!];
    const entry = counts.get(keyOf(rgb));
    if (entry) entry.count += 1;
    else counts.set(keyOf(rgb), { rgb, count: 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count).map((entry) => entry.rgb);
}

/**
 * Merges the rarest colours into their nearest kept neighbour until the set fits the profile's
 * colour budget. Merging only ever reduces per-tile colour counts, so tile caps stay intact.
 */
export function fitColourBudget(image: RgbaImage, profile: GameHardwareProfile): RgbaImage {
  const budget = colourBudget(profile);
  const colours = actualColours(image);
  if (colours.length <= budget) return image;
  const kept = colours.slice(0, budget);
  for (let at = 0; at < image.data.length; at += 4) {
    if (image.data[at + 3] === 0) continue;
    const [r, g, b] = nearest(kept, image.data[at]!, image.data[at + 1]!, image.data[at + 2]!);
    image.data.set([r, g, b, 255], at);
  }
  return image;
}

const hexOf = (rgb: Rgb): string => `#${rgb.map((value) => value.toString(16).padStart(2, "0")).join("")}`;

/** Groups actual colours into hardware palettes: the most common colour is shared, the rest fill palettes. */
export function groupPalettes(colours: readonly Rgb[], profile: GameHardwareProfile): string[][] {
  if (colours.length === 0) return [[hexOf(masterColour(profile.id, 0, 0, 0))]];
  const shared = colours[0]!;
  const perPalette = Math.max(1, profile.colorsPerPalette - 1);
  const groups: string[][] = [];
  for (let i = 1; i < colours.length; i += perPalette) {
    groups.push([hexOf(shared), ...colours.slice(i, i + perPalette).map(hexOf)]);
  }
  if (groups.length === 0) groups.push([hexOf(shared)]);
  return groups;
}

export interface AssetLimitViolation {
  rule: "colours-per-tile" | "total-colours" | "off-palette" | "tile-alignment";
  tileX?: number;
  tileY?: number;
  count: number;
  limit: number;
  message: string;
}

export interface AssetLimitResult {
  ok: boolean;
  profileId: GameHardwareProfile["id"];
  tiles: number;
  maxColoursPerTile: number;
  totalColours: number;
  violations: AssetLimitViolation[];
}

/** Re-reads actual pixels against the profile: the import checker the row asks for. */
export function verifyAssetLimits(image: RgbaImage, profile: GameHardwareProfile): AssetLimitResult {
  const tile = profile.tilePixels;
  const violations: AssetLimitViolation[] = [];
  if (image.width % tile !== 0 || image.height % tile !== 0) {
    violations.push({ rule: "tile-alignment", count: image.width, limit: tile, message: `${image.width}x${image.height} is not a whole number of ${tile}px tiles` });
  }
  const totals = new Set<string>();
  let maxPerTile = 0;
  for (let tileY = 0; tileY < image.height; tileY += tile) {
    for (let tileX = 0; tileX < image.width; tileX += tile) {
      const inTile = new Set<string>();
      for (let y = tileY; y < Math.min(tileY + tile, image.height); y += 1) {
        for (let x = tileX; x < Math.min(tileX + tile, image.width); x += 1) {
          const at = (y * image.width + x) * 4;
          if (image.data[at + 3] === 0) continue;
          const rgb: Rgb = [image.data[at]!, image.data[at + 1]!, image.data[at + 2]!];
          inTile.add(keyOf(rgb));
          totals.add(keyOf(rgb));
          if (!isMasterColour(profile.id, rgb)) {
            violations.push({ rule: "off-palette", tileX: tileX / tile, tileY: tileY / tile, count: 1, limit: 0, message: `pixel (${x},${y}) is #${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}, not a ${profile.label} colour` });
            y = image.height;
            break;
          }
        }
      }
      maxPerTile = Math.max(maxPerTile, inTile.size);
      if (inTile.size > profile.colorsPerPalette - 1) {
        violations.push({
          rule: "colours-per-tile",
          tileX: tileX / tile,
          tileY: tileY / tile,
          count: inTile.size,
          limit: profile.colorsPerPalette - 1,
          message: `tile (${tileX / tile},${tileY / tile}) uses ${inTile.size} opaque colours plus the shared colour (limit ${profile.colorsPerPalette} per palette)`,
        });
      }
    }
  }
  const budget = colourBudget(profile);
  if (totals.size > budget) {
    violations.push({ rule: "total-colours", count: totals.size, limit: budget, message: `${totals.size} colours over ${profile.maxPalettes} palettes of ${profile.colorsPerPalette}` });
  }
  return {
    ok: violations.length === 0,
    profileId: profile.id,
    tiles: Math.ceil(image.width / tile) * Math.ceil(image.height / tile),
    maxColoursPerTile: maxPerTile,
    totalColours: totals.size,
    violations: violations.slice(0, 24),
  };
}
