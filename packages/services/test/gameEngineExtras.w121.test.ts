// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Game engine extras (specs/game-engine-mode.md, rows 2874, 2875, 2877, 2878, 2881, 2882, 2884,
// 2885, 2886): generated art, level format, editor endpoint, APU driver, accessibility, netplay and
// the release manual. The real app run is tests/fixtures/game-engine-extras.w121.mjs.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createGameEngine } from "../src/game-engine/gameEngineHost.js";
import { generateGameAssets, decodePngToRgba } from "../src/game-engine/gameEngineAssets.js";
import { startEditorServer } from "../src/game-engine/gameEngineEditor.js";
import { manualPdf } from "../src/game-engine/gameEngineKits.js";
import { runNetplayCheck } from "../src/game-engine/gameEngineNetplay.js";
import { DEFAULT_GAME_ACCESSIBILITY, defaultGameLevel, gameLevelSchema, gamePlaytestReportSchema, hardwareProfile } from "@orvlet/shared/game-engine-mode";

async function setup(target: "web" | "console-style" | "macos-native" = "web") {
  const ws = await mkdtemp(join(tmpdir(), "orvlet-game-extras-"));
  const engine = createGameEngine(async () => true, { rootDir: () => join(ws, ".data"), env: () => process.env });
  const scope = { taskId: "task-1", workspacePath: ws };
  const created = await engine.handle({ ...scope, request: { kind: "create", name: "Star Runner", target } });
  assert.equal(created.kind, "project");
  if (created.kind !== "project") throw new Error("unreachable");
  const root = await realpath(join(ws, created.project.folder));
  return { ws, engine, scope, projectId: created.project.id, root, project: created.project };
}

test("a new project ships generated art, a level, an editor and the design document", async () => {
  const { ws, engine, scope, projectId, root } = await setup("console-style");
  try {
    const manifest = JSON.parse(await readFile(join(root, "assets/assets.json"), "utf8"));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.source, "procedural-local");
    assert.ok(manifest.atlas.entries.length >= 10);
    assert.ok(manifest.palette.length <= hardwareProfile("none").colorsPerPalette);
    const png = await readFile(join(root, "assets/atlas.png"));
    const decoded = decodePngToRgba(png);
    assert.equal(decoded.width, manifest.atlas.width);
    assert.equal(decoded.height, manifest.atlas.height);
    const level = gameLevelSchema.parse(JSON.parse(await readFile(join(root, "assets/levels/level-1.json"), "utf8")));
    assert.equal(level.tileSize, 8);
    assert.equal(level.tiles.length, level.width * level.height);
    const design = await readFile(join(root, ".orvlet/game/engine-design.md"), "utf8");
    assert.match(design, /Why this shape/u);
    assert.match(design, /Alternatives considered/u);
    assert.equal((await stat(join(root, "editor/index.html"))).isFile(), true);
    const read = await engine.handle({ ...scope, request: { kind: "read", projectId } });
    assert.equal(read.kind, "project");
    if (read.kind === "project") {
      assert.deepEqual(read.project.accessibility, DEFAULT_GAME_ACCESSIBILITY);
      assert.equal(read.project.assetSource, "procedural-local");
      assert.equal(typeof read.project.levelDigest, "number");
    }
  } finally {
    await engine.stopAll();
    await rm(ws, { recursive: true, force: true });
  }
});

test("the built core loads the level and the generated atlas, and saves round-trip", async () => {
  const { ws, engine, scope, projectId, root } = await setup("console-style");
  try {
    const built = await engine.handle({ ...scope, request: { kind: "build", projectId } });
    assert.equal(built.kind, "build");
    if (built.kind !== "build") throw new Error("unreachable");
    assert.equal(built.result.ok, true, built.result.message);
    const atlas = await readFile(join(root, "dist/atlas.js"), "utf8");
    assert.match(atlas, /__ORVLET_ATLAS/u);
    const core = (await import(`${pathToFileURL(join(root, "dist/core.mjs")).href}?case=${Date.now()}`)) as {
      createState(seed: number): unknown;
      step(state: unknown, input: { left: boolean; right: boolean; jump: boolean; start: boolean }): unknown;
      digest(state: unknown): number;
      frameSprites(state: unknown): { asset: string; id: string }[];
      encodeSave(state: unknown): Uint8Array;
      decodeSave(bytes: Uint8Array): unknown;
      LEVEL_DIGEST: number;
      LEVEL: { name: string; tileSize: number };
    };
    assert.equal(typeof core.LEVEL_DIGEST, "number");
    assert.equal(core.LEVEL.name, "level-1");
    const state = core.createState(7);
    const before = core.digest(state);
    for (let frame = 0; frame < 90; frame += 1) core.step(state, { left: false, right: frame < 60, jump: frame === 10, start: false });
    assert.notEqual(core.digest(state), before);
    const sprites = core.frameSprites(state);
    assert.ok(sprites.some((sprite) => sprite.asset === "player-0" || sprite.asset === "player-1"));
    assert.ok(sprites.some((sprite) => sprite.asset === "tile-ground"));
    assert.ok(sprites.some((sprite) => sprite.asset === "bg-sky"));
    const bytes = core.encodeSave(state);
    assert.equal(bytes.length, 32);
    const restored = core.decodeSave(bytes) as { frame: number; score: number; levelDigest: number };
    assert.equal(restored.frame, (state as { frame: number }).frame);
    assert.equal(restored.levelDigest, core.LEVEL_DIGEST);
  } finally {
    await engine.stopAll();
    await rm(ws, { recursive: true, force: true });
  }
});

test("the Game Boy APU renders original chiptune PCM from register writes", async () => {
  const { ws, engine, root } = await setup("console-style");
  try {
    const apu = (await import(`${pathToFileURL(join(root, "src/apu.ts")).href}?case=${Date.now()}`)) as {
      createMusicBox(): { renderSeconds(seconds: number): { samples: number; rms: number }; status(): Record<string, unknown> };
      CHIP: { id: string; channels: string[] };
    };
    assert.equal(apu.CHIP.id, "gameboy-dmg");
    assert.equal(apu.CHIP.channels.length, 4);
    const music = apu.createMusicBox();
    const rendered = music.renderSeconds(0.5);
    assert.equal(rendered.samples, 24_000);
    assert.ok(rendered.rms > 0.001, `the APU output is audible (rms ${rendered.rms})`);
    const status = music.status();
    assert.equal(status.chip, "gameboy-dmg");
    assert.ok(Number(status.registerWrites) > 0);
    assert.ok(Number(status.samplesRendered) >= 24_000);
  } finally {
    await engine.stopAll();
    await rm(ws, { recursive: true, force: true });
  }
});

test("the level editor endpoint reads and saves the engine's level format", async () => {
  const { ws, engine, root } = await setup();
  const server = await startEditorServer(root);
  try {
    const base = server.url.replace(/index\.html$/u, "");
    const loaded = (await (await fetch(`${base}api/level`)).json()) as { level: ReturnType<typeof defaultGameLevel>; digest: number };
    assert.equal(loaded.level.name, "level-1");
    const edited = { ...loaded.level, tiles: [...loaded.level.tiles] };
    edited.tiles[0] = 2;
    const saved = (await (await fetch(`${base}api/level`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level: edited }) })).json()) as { ok: boolean; digest: number };
    assert.equal(saved.ok, true);
    assert.notEqual(saved.digest, loaded.digest);
    const reread = JSON.parse(await readFile(join(root, "assets/levels/level-1.json"), "utf8"));
    assert.equal(reread.tiles[0], 2);
    const manifest = (await (await fetch(`${base}api/assets`)).json()) as { manifest: { source: string } };
    assert.equal(manifest.manifest.source, "procedural-local");
  } finally {
    await server.close();
    await engine.stopAll();
    await rm(ws, { recursive: true, force: true });
  }
});

test("rollback netplay matches the in-order reference under latency and loss", async () => {
  const { ws, engine, scope, projectId, root } = await setup("web");
  try {
    const built = await engine.handle({ ...scope, request: { kind: "build", projectId } });
    assert.equal(built.kind, "build");
    if (built.kind !== "build") throw new Error("unreachable");
    assert.equal(built.result.ok, true);
    const report = await runNetplayCheck(root, { frames: 900, latencyFrames: 4, lossPercent: 5 });
    assert.equal(report.digestMatch, true);
    assert.ok(report.rollbacks > 0);
    assert.ok(report.resimulatedFrames > 0);
    assert.ok(report.maxRollbackDepth >= 4);
    assert.equal(report.players, 2);
  } finally {
    await engine.stopAll();
    await rm(ws, { recursive: true, force: true });
  }
});

test("generated assets respect the Game Boy palette and tile limits", async () => {
  const ws = await mkdtemp(join(tmpdir(), "orvlet-game-assets-"));
  try {
    const profile = hardwareProfile("gameboy-dmg");
    const generated = await generateGameAssets(ws, { profile, seed: 11 });
    assert.equal(generated.manifest.palette.length, profile.colorsPerPalette);
    assert.equal(generated.manifest.tileSize, 8);
    const scene = JSON.parse(await readFile(join(ws, "assets/scene.json"), "utf8"));
    assert.ok(scene.palettes[0].colors.length <= profile.colorsPerPalette);
    const level = JSON.parse(await readFile(join(ws, "assets/levels/level-1.json"), "utf8"));
    assert.equal(level.tileSize, 8);
    // Regenerating art keeps the user's level file.
    const edited = { ...level, name: "user-level", tiles: [...level.tiles] };
    edited.tiles[0] = 3;
    await writeFile(join(ws, "assets/levels/level-1.json"), JSON.stringify(edited));
    await generateGameAssets(ws, { profile, seed: 12 });
    const kept = JSON.parse(await readFile(join(ws, "assets/levels/level-1.json"), "utf8"));
    assert.equal(kept.name, "user-level");
    assert.equal(kept.tiles[0], 3);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("the local image-model route quantises painted pixels to the target palette", async () => {
  const ws = await mkdtemp(join(tmpdir(), "orvlet-game-model-assets-"));
  try {
    const profile = hardwareProfile("gameboy-dmg");
    const generated = await generateGameAssets(ws, {
      profile,
      seed: 3,
      source: "engine-image-model",
      painter: async (_prompt, width, height) => {
        const pixels = new Uint8Array(width * height * 4);
        for (let index = 0; index < width * height; index += 1) {
          pixels[index * 4] = index % 256;
          pixels[index * 4 + 1] = (index * 3) % 256;
          pixels[index * 4 + 2] = (index * 7) % 256;
          pixels[index * 4 + 3] = 255;
        }
        return pixels;
      },
    });
    assert.equal(generated.manifest.source, "engine-image-model");
    const palette = new Set(generated.manifest.palette.map((color) => color.toLowerCase()));
    assert.ok(palette.size > 0 && palette.size <= profile.colorsPerPalette,
      "The generated set must stay within the hardware palette budget; it need not use every colour");
    const atlas = decodePngToRgba(await readFile(join(ws, "assets/atlas.png")));
    const seen = new Set<string>();
    for (let pixel = 0; pixel < atlas.width * atlas.height; pixel += 1) {
      const offset = pixel * 4;
      if (atlas.data[offset + 3] === 0) continue;
      seen.add(`#${[atlas.data[offset], atlas.data[offset + 1], atlas.data[offset + 2]].map((value) => value!.toString(16).padStart(2, "0")).join("")}`);
    }
    for (const color of seen) assert.ok(palette.has(color), `atlas colour ${color} is in the target palette`);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("the guest's playtest report validates once the Host adds the project and video path", () => {
  const guestReport = {
    version: 1,
    id: "playtest-mw02ioen",
    strategy: "search",
    seed: 7,
    frames: 900,
    cleared: true,
    score: 4,
    gemsTotal: 5,
    gemsCollected: 4,
    framesToClear: 600,
    gemFrames: [120, 240, 360, 480],
    findings: [{ id: "unreachable-gem-0", kind: "unreachable", frame: 900, message: "The agent could not reach gem-0 at x=300, y=8.", evidence: { video: "gameplay.webm", atSeconds: 13 } }],
    video: { bytes: 12345, seconds: 15 },
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
  };
  const parsed = gamePlaytestReportSchema.safeParse({ ...guestReport, projectId: "g-12345678", video: { ...guestReport.video, path: ".orvlet/game/playtests/playtest-mw02ioen/gameplay.webm" } });
  assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
});

test("the printed manual is a valid PDF at keep-case page size", () => {
  const project = { name: "Star Runner", target: "macos-native", hardwareProfile: "none", builds: [{ id: "build-1234abcd" }] } as never;
  const pdf = manualPdf(project, "Left/Right: move\nSpace: jump");
  assert.equal(pdf.subarray(0, 5).toString("ascii"), "%PDF-");
  const text = pdf.toString("latin1");
  assert.match(text, /\/MediaBox \[0 0 389 540\]/u);
  assert.match(text, /\/Count 3/u);
  assert.match(text, /CONTROLS/u);
  assert.match(text, /ACCESSIBILITY/u);
});
