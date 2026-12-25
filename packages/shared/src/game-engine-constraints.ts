// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Target hardware profiles and the pre-build constraint checker (specs/game-engine-mode.md, row
 * 2876). The checker turns a scene manifest into the exact frame and asset at fault. Pure.
 */
import { z } from "zod";

/** Kept local so this module has no dependency on the service contract (no import cycle). */
type GameTargetId = "macos-native" | "ios-simulator" | "appletv" | "android" | "web" | "console-style";

/** Hardware constraint profiles. The first profile is the DMG Game Boy, the canonical tight target. */
export interface GameHardwareProfile {
  id: "gameboy-dmg" | "nes" | "snes" | "genesis" | "c64" | "none";
  /** The sound chip whose register-level driver the generated project gets (game-engine-template-chips.ts). */
  soundChip: "gameboy-apu" | "nes-2a03" | "spc700" | "ym2612" | "sid-6581" | "none";
  /** Tile edge in pixels of the generated art. */
  tilePixels: number;
  label: string;
  maxSpritesPerScanline: number;
  maxSpritesTotal: number;
  colorsPerPalette: number;
  maxPalettes: number;
  vramBytes: number;
  romBytes: number;
  saveBytes: number;
  saveMedia: GameSaveMedia;
  mappers: readonly { id: string; maxRomBytes: number; label: string }[];
}

export const GAME_HARDWARE_PROFILES: readonly GameHardwareProfile[] = [
  {
    id: "gameboy-dmg",
    label: "Game Boy (DMG)",
    soundChip: "gameboy-apu",
    tilePixels: 8,
    maxSpritesPerScanline: 10,
    maxSpritesTotal: 40,
    colorsPerPalette: 4,
    maxPalettes: 3,
    vramBytes: 8 * 1024,
    romBytes: 32 * 1024,
    saveBytes: 8 * 1024,
    saveMedia: "cartridge-sram",
    mappers: [
      { id: "none", maxRomBytes: 32 * 1024, label: "No mapper (32 KiB)" },
      { id: "mbc1", maxRomBytes: 2 * 1024 * 1024, label: "MBC1 (2 MiB)" },
      { id: "mbc5", maxRomBytes: 8 * 1024 * 1024, label: "MBC5 (8 MiB)" },
    ],
  },
  {
    id: "nes",
    label: "NES (Famicom)",
    soundChip: "nes-2a03",
    tilePixels: 8,
    maxSpritesPerScanline: 8,
    maxSpritesTotal: 64,
    colorsPerPalette: 4,
    maxPalettes: 8,
    vramBytes: 2 * 1024 + 8 * 1024,
    romBytes: 40 * 1024,
    saveBytes: 8 * 1024,
    saveMedia: "cartridge-sram",
    mappers: [
      { id: "nrom", maxRomBytes: 40 * 1024, label: "NROM (32 KiB PRG + 8 KiB CHR)" },
      { id: "mmc1", maxRomBytes: 512 * 1024, label: "MMC1 (512 KiB)" },
      { id: "mmc3", maxRomBytes: 1024 * 1024, label: "MMC3 (1 MiB)" },
    ],
  },
  {
    id: "snes",
    label: "Super Nintendo (SNES)",
    soundChip: "spc700",
    tilePixels: 8,
    maxSpritesPerScanline: 32,
    maxSpritesTotal: 128,
    colorsPerPalette: 16,
    maxPalettes: 16,
    vramBytes: 64 * 1024,
    romBytes: 4 * 1024 * 1024,
    saveBytes: 32 * 1024,
    saveMedia: "cartridge-sram",
    mappers: [
      { id: "lorom", maxRomBytes: 4 * 1024 * 1024, label: "LoROM (4 MiB)" },
      { id: "hirom", maxRomBytes: 4 * 1024 * 1024, label: "HiROM (4 MiB)" },
    ],
  },
  {
    id: "genesis",
    label: "Sega Genesis (Mega Drive)",
    soundChip: "ym2612",
    tilePixels: 8,
    maxSpritesPerScanline: 20,
    maxSpritesTotal: 80,
    colorsPerPalette: 16,
    maxPalettes: 4,
    vramBytes: 64 * 1024,
    romBytes: 4 * 1024 * 1024,
    saveBytes: 64 * 1024,
    saveMedia: "cartridge-sram",
    mappers: [{ id: "none", maxRomBytes: 4 * 1024 * 1024, label: "No mapper (4 MiB)" }],
  },
  {
    id: "c64",
    label: "Commodore 64",
    soundChip: "sid-6581",
    tilePixels: 8,
    maxSpritesPerScanline: 8,
    maxSpritesTotal: 8,
    colorsPerPalette: 4,
    maxPalettes: 1,
    vramBytes: 16 * 1024,
    romBytes: 64 * 1024,
    saveBytes: 170 * 1024,
    saveMedia: "disc",
    mappers: [{ id: "prg", maxRomBytes: 64 * 1024, label: "PRG file (64 KiB)" }],
  },
  {
    id: "none",
    label: "No hardware floor (modern target)",
    soundChip: "none",
    tilePixels: 16,
    maxSpritesPerScanline: 1024,
    maxSpritesTotal: 4096,
    colorsPerPalette: 256,
    maxPalettes: 64,
    vramBytes: 512 * 1024 * 1024,
    romBytes: 4 * 1024 * 1024 * 1024,
    saveBytes: 64 * 1024,
    saveMedia: "file",
    mappers: [{ id: "none", maxRomBytes: 4 * 1024 * 1024 * 1024, label: "No mapper" }],
  },
] as const;

export function hardwareProfile(id: string): GameHardwareProfile {
  return GAME_HARDWARE_PROFILES.find((profile) => profile.id === id) ?? GAME_HARDWARE_PROFILES[1]!;
}

export type GameSaveMedia = "cartridge-sram" | "memory-card" | "disc" | "file";
export type GameSaveBackend = "cartridge-sram" | "memory-card" | "disc" | "file";

/** The save media a target uses by default (rows 2883). */
export function saveBackendForTarget(target: GameTargetId, profile: string): GameSaveBackend {
  if (profile === "c64") return "disc";
  if (profile !== "none") return "cartridge-sram";
  if (target === "console-style") return "memory-card";
  if (target === "web") return "file";
  return "file";
}

export function saveCapacityBytes(backend: GameSaveBackend, profile: GameHardwareProfile): number {
  if (backend === "cartridge-sram") return profile.saveBytes;
  if (backend === "memory-card") return 128 * 1024;
  if (backend === "disc") return profile.saveMedia === "disc" ? profile.saveBytes : 64 * 1024;
  return 64 * 1024;
}

// -------------------------------------------------------------------------------------------------
// Scene manifest: the engine's own art and level file, and the input of the constraint checker.
// -------------------------------------------------------------------------------------------------

export const gameSceneSpriteSchema = z
  .object({
    id: z.string().min(1).max(80),
    asset: z.string().min(1).max(1024),
    x: z.number().int().min(-4096).max(65536),
    y: z.number().int().min(-4096).max(65536),
    w: z.number().int().min(1).max(4096),
    h: z.number().int().min(1).max(4096),
    palette: z.string().min(1).max(80),
  })
  .strict();

export const gameSceneSchema = z
  .object({
    version: z.literal(1),
    frames: z
      .array(
        z
          .object({
            id: z.string().min(1).max(80),
            sprites: z.array(gameSceneSpriteSchema).max(4096),
          })
          .strict(),
      )
      .min(1)
      .max(256),
    palettes: z
      .array(
        z
          .object({
            id: z.string().min(1).max(80),
            colors: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/u)).min(1).max(256),
          })
          .strict(),
      )
      .min(1)
      .max(256),
    tiles: z
      .array(
        z
          .object({
            asset: z.string().min(1).max(1024),
            tiles: z.number().int().min(0).max(65536),
            bytesPerTile: z.number().int().min(1).max(256),
          })
          .strict(),
      )
      .max(4096),
    rom: z
      .object({
        mapper: z.string().min(1).max(40),
        bytes: z.number().int().min(0).max(64 * 1024 * 1024),
      })
      .strict(),
  })
  .strict();
export type GameScene = z.output<typeof gameSceneSchema>;

export interface GameConstraintViolation {
  rule: "sprites-per-scanline" | "sprites-total" | "palette-colors" | "palette-count" | "vram" | "rom-size" | "mapper" | "save-size";
  message: string;
  /** The exact asset (project-relative) at fault. */
  asset?: string;
  /** The frame at fault, when the rule is per-frame. */
  frame?: string;
  spriteId?: string;
  paletteId?: string;
  scanline?: number;
  count?: number;
  limit?: number;
}

export interface GameConstraintResult {
  ok: boolean;
  profileId: string;
  profileLabel: string;
  violations: GameConstraintViolation[];
  checked: { frames: number; sprites: number; maxSpritesPerScanline: number; palettes: number; tiles: number; vramBytes: number; romBytes: number; mapper: string };
}

/**
 * Checks the scene manifest against the target's hardware profile before a build. It reports the
 * exact frame and asset at fault, never just a count: e.g. "frame walk, assets/boss.png#boss:
 * 12 sprites on scanline 104 (limit 10)".
 */
export function checkSceneConstraints(scene: GameScene, profile: GameHardwareProfile): GameConstraintResult {
  const violations: GameConstraintViolation[] = [];
  let maxPerLine = 0;
  let maxSprites = 0;
  for (const frame of scene.frames) {
    maxSprites = Math.max(maxSprites, frame.sprites.length);
    if (frame.sprites.length > profile.maxSpritesTotal) {
      violations.push({ rule: "sprites-total", message: `frame ${frame.id}: ${frame.sprites.length} sprites (limit ${profile.maxSpritesTotal})`, frame: frame.id, count: frame.sprites.length, limit: profile.maxSpritesTotal });
    }
    const lines = new Map<number, { sprite: (typeof frame.sprites)[number]; count: number }[]>();
    for (const sprite of frame.sprites) {
      // A sprite occupies every scanline its box covers; the busiest line is what the hardware sees.
      for (let y = sprite.y; y < sprite.y + sprite.h; y += 1) {
        const entries = lines.get(y) ?? [];
        entries.push({ sprite, count: 0 });
        lines.set(y, entries);
      }
    }
    for (const [scanline, entries] of lines) {
      const count = entries.length;
      maxPerLine = Math.max(maxPerLine, count);
      if (count > profile.maxSpritesPerScanline) {
        const worst = entries[entries.length - 1]!.sprite;
        violations.push({
          rule: "sprites-per-scanline",
          message: `frame ${frame.id}: ${count} sprites on scanline ${scanline} (limit ${profile.maxSpritesPerScanline})`,
          frame: frame.id,
          scanline,
          count,
          limit: profile.maxSpritesPerScanline,
          asset: worst.asset,
          spriteId: worst.id,
        });
      }
    }
  }
  const palettes = scene.palettes.length;
  if (palettes > profile.maxPalettes) {
    violations.push({ rule: "palette-count", message: `${palettes} palettes (limit ${profile.maxPalettes})`, count: palettes, limit: profile.maxPalettes, paletteId: scene.palettes[profile.maxPalettes]?.id });
  }
  for (const palette of scene.palettes) {
    if (palette.colors.length > profile.colorsPerPalette) {
      violations.push({ rule: "palette-colors", message: `palette ${palette.id}: ${palette.colors.length} colours (limit ${profile.colorsPerPalette})`, paletteId: palette.id, count: palette.colors.length, limit: profile.colorsPerPalette });
    }
  }
  let vramBytes = 0;
  for (const tile of scene.tiles) {
    vramBytes += tile.tiles * tile.bytesPerTile;
    if (vramBytes > profile.vramBytes) {
      violations.push({ rule: "vram", message: `${vramBytes} bytes of tiles (limit ${profile.vramBytes})`, asset: tile.asset, count: vramBytes, limit: profile.vramBytes });
    }
  }
  const mapper = profile.mappers.find((entry) => entry.id === scene.rom.mapper);
  if (!mapper) {
    violations.push({ rule: "mapper", message: `mapper ${scene.rom.mapper} is not available for ${profile.label}`, asset: "assets/scene.json", limit: profile.romBytes });
  } else if (scene.rom.bytes > mapper.maxRomBytes) {
    violations.push({ rule: "rom-size", message: `${scene.rom.bytes} bytes of ROM with mapper ${mapper.id} (limit ${mapper.maxRomBytes})`, asset: "assets/scene.json", count: scene.rom.bytes, limit: mapper.maxRomBytes });
  }
  return {
    ok: violations.length === 0,
    profileId: profile.id,
    profileLabel: profile.label,
    violations,
    checked: { frames: scene.frames.length, sprites: scene.frames.reduce((sum, frame) => sum + frame.sprites.length, 0), maxSpritesPerScanline: maxPerLine, palettes, tiles: scene.tiles.reduce((sum, tile) => sum + tile.tiles, 0), vramBytes, romBytes: scene.rom.bytes, mapper: scene.rom.mapper },
  };
}

