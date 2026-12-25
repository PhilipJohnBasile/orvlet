// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Hardware constraint checker (specs/game-engine-mode.md, row 2876): every rule reports the exact
// frame or asset at fault, and the DMG profile refuses before a build runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GAME_HARDWARE_PROFILES,
  checkSceneConstraints,
  gameSceneSchema,
  hardwareProfile,
  saveBackendForTarget,
  saveCapacityBytes,
} from "@orvlet/shared/game-engine-mode";
import { GAME_SCENE_TEMPLATE } from "@orvlet/shared/game-engine-template-project";

const profile = hardwareProfile("gameboy-dmg");
const base = gameSceneSchema.parse(JSON.parse(GAME_SCENE_TEMPLATE));

test("the generated scene fits the DMG profile", () => {
  const result = checkSceneConstraints(base, profile);
  assert.equal(result.ok, true);
  assert.equal(result.violations.length, 0);
  assert.ok(result.checked.maxSpritesPerScanline <= profile.maxSpritesPerScanline);
  assert.ok(result.checked.vramBytes <= profile.vramBytes);
  assert.equal(result.checked.mapper, "none");
});

test("sprites per scanline name the frame, scanline and asset", () => {
  const scene = structuredClone(base);
  scene.frames[0]!.sprites = Array.from({ length: 14 }, (_, index) => ({
    id: `boss-${index}`,
    asset: "assets/boss.png",
    x: index,
    y: 100,
    w: 8,
    h: 8,
    palette: "sky",
  }));
  const result = checkSceneConstraints(scene, profile);
  assert.equal(result.ok, false);
  const violation = result.violations.find((entry) => entry.rule === "sprites-per-scanline");
  assert.ok(violation);
  assert.equal(violation.frame, "idle");
  assert.equal(violation.scanline, 100);
  assert.equal(violation.count, 14);
  assert.equal(violation.limit, 10);
  assert.equal(violation.asset, "assets/boss.png");
  assert.match(violation.message, /frame idle: 14 sprites on scanline 100/u);
});

test("palette, VRAM, ROM and mapper limits each report their own fault", () => {
  const scene = structuredClone(base);
  scene.palettes[0]!.colors = ["#000000", "#111111", "#222222", "#333333", "#444444"];
  scene.tiles = [{ asset: "assets/huge.png", tiles: 1024, bytesPerTile: 16 }];
  scene.rom = { mapper: "none", bytes: 64 * 1024 };
  const result = checkSceneConstraints(scene, profile);
  const rules = new Set(result.violations.map((entry) => entry.rule));
  assert.ok(rules.has("palette-colors"));
  assert.ok(rules.has("vram"));
  assert.ok(rules.has("rom-size"));
  const vram = result.violations.find((entry) => entry.rule === "vram");
  assert.equal(vram?.asset, "assets/huge.png");
  assert.equal(vram?.limit, profile.vramBytes);
  const rom = result.violations.find((entry) => entry.rule === "rom-size");
  assert.equal(rom?.asset, "assets/scene.json");
});

test("an unavailable mapper is refused by name", () => {
  const scene = structuredClone(base);
  scene.rom = { mapper: "mmc3", bytes: 1024 };
  const result = checkSceneConstraints(scene, profile);
  const mapper = result.violations.find((entry) => entry.rule === "mapper");
  assert.ok(mapper);
  assert.match(mapper.message, /mmc3/u);
});

test("the modern profile has no DMG floor", () => {
  const scene = structuredClone(base);
  scene.frames[0]!.sprites = Array.from({ length: 60 }, (_, index) => ({
    id: `s-${index}`,
    asset: "assets/sky.png",
    x: index,
    y: 100,
    w: 8,
    h: 8,
    palette: "sky",
  }));
  assert.equal(checkSceneConstraints(scene, hardwareProfile("none")).ok, true);
  assert.deepEqual(
    GAME_HARDWARE_PROFILES.map((entry) => entry.id),
    ["gameboy-dmg", "nes", "snes", "genesis", "c64", "none"],
  );
  assert.equal(GAME_HARDWARE_PROFILES.length, 6);
});

test("each target saves through its own media and capacity (row 2883)", () => {
  assert.equal(saveBackendForTarget("web", "none"), "file");
  assert.equal(saveBackendForTarget("macos-native", "none"), "file");
  assert.equal(saveBackendForTarget("console-style", "none"), "memory-card");
  assert.equal(saveBackendForTarget("console-style", "gameboy-dmg"), "cartridge-sram");
  assert.equal(saveCapacityBytes("cartridge-sram", profile), 8 * 1024);
  assert.equal(saveCapacityBytes("memory-card", profile), 128 * 1024);
  assert.equal(saveCapacityBytes("file", profile), 64 * 1024);
});
