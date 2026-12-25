// Row 2874: image-model pixels are quantised to each console target's real limits (master
// palette, tile size, colours per tile, palette budget) and the import checker re-reads the
// actual pixels. Covers every console profile, not only the DMG.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { GAME_HARDWARE_PROFILES, checkSceneConstraints, gameSceneSchema, hardwareProfile } from "@orvlet/shared/game-engine-mode";
import { actualColours, colourBudget, fitColourBudget, groupPalettes, masterColour, quantiseToProfile, verifyAssetLimits, type RgbaImage } from "../src/game-studio/consoleAssets.js";
import { decodePngToRgba, generateGameAssets } from "../src/game-engine/gameEngineAssets.js";

/** A deliberately unquantised picture: smooth gradients with far too many colours per tile. */
function noisy(width: number, height: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data.set([(x * 37 + y * 11) % 256, (x * 17 + y * 53) % 256, (x * 91 + y * 7) % 256, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

test("quantising to every console profile passes the pixel checker; raw pixels fail it", () => {
  for (const profile of GAME_HARDWARE_PROFILES.filter((entry) => entry.id !== "none")) {
    const raw = noisy(64, 64);
    assert.equal(verifyAssetLimits(raw, profile).ok, false, `${profile.id} rejects raw pixels`);
    const quantised = quantiseToProfile(noisy(64, 64), profile);
    const fitted = fitColourBudget(quantised, profile);
    const check = verifyAssetLimits(fitted, profile);
    assert.equal(check.ok, true, `${profile.id}: ${check.violations[0]?.message ?? ""}`);
    assert.ok(check.maxColoursPerTile <= profile.colorsPerPalette - 1, `${profile.id} per-tile cap`);
    assert.ok(check.totalColours <= colourBudget(profile), `${profile.id} colour budget`);
    const palettes = groupPalettes(actualColours(fitted), profile);
    assert.ok(palettes.length <= profile.maxPalettes, `${profile.id} groups into ${palettes.length} palettes`);
    assert.ok(palettes.every((palette) => palette.length <= profile.colorsPerPalette));
  }
});

test("master colours snap to the hardware: DMG shades, SNES 15-bit, Genesis 9-bit", () => {
  assert.deepEqual(masterColour("gameboy-dmg", 255, 255, 255), [155, 188, 15]);
  assert.deepEqual(masterColour("gameboy-dmg", 0, 0, 0), [15, 56, 15]);
  assert.deepEqual(masterColour("snes", 128, 64, 255), [132, 66, 255]);
  assert.deepEqual(masterColour("genesis", 128, 64, 255), [146, 73, 255]);
});

test("model-painted assets import into NES and Genesis games within limits and pass the scene checker", async () => {
  for (const profileId of ["nes", "genesis"] as const) {
    const ws = await mkdtemp(join(tmpdir(), "orvlet-assets2874-"));
    try {
      const profile = hardwareProfile(profileId);
      const generated = await generateGameAssets(ws, {
        profile,
        seed: 5,
        source: "engine-image-model",
        painter: async (_prompt, width, height) => noisy(width, height).data,
      });
      assert.equal(generated.manifest.source, "engine-image-model");
      const atlas = decodePngToRgba(await readFile(join(ws, "assets/atlas.png")));
      // Each atlas entry is tile-aligned art; verify the entry rectangles against the profile.
      for (const entry of generated.manifest.atlas.entries) {
        const sub: RgbaImage = { width: entry.w, height: entry.h, data: new Uint8Array(entry.w * entry.h * 4) };
        for (let y = 0; y < entry.h; y += 1) {
          const from = ((entry.y + y) * atlas.width + entry.x) * 4;
          sub.data.set(atlas.data.subarray(from, from + entry.w * 4), y * entry.w * 4);
        }
        const check = verifyAssetLimits(sub, profile);
        assert.equal(check.ok, true, `${profileId} ${entry.id}: ${check.violations[0]?.message ?? ""}`);
      }
      const scene = gameSceneSchema.parse(JSON.parse(await readFile(join(ws, "assets/scene.json"), "utf8")));
      const result = checkSceneConstraints(scene, profile);
      assert.equal(result.ok, true, `${profileId} scene: ${result.violations[0]?.message ?? ""}`);
      assert.ok(scene.palettes.length <= profile.maxPalettes);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  }
});
