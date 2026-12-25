// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Game engine mode on the Local Host (specs/game-engine-mode.md, rows 2845, 2848, 2876, 2879,
// 2883, 2887): scaffold, local build, replay gate, save media, preview server, constraints, export.
// The real app run is tests/fixtures/game-engine-mode.w78.mjs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGameEngine } from "../src/game-engine/gameEngineHost.js";
import type { GameEngineResponse } from "@orvlet/shared/game-engine-mode";

async function setup(target: "web" | "console-style" = "web") {
  const ws = await mkdtemp(join(tmpdir(), "orvlet-game-"));
  const engine = createGameEngine(async () => true, { rootDir: () => join(ws, ".data"), env: () => process.env });
  const scope = { taskId: "task-1", workspacePath: ws };
  const created = await engine.handle({ ...scope, request: { kind: "create", name: "Star Runner", target } });
  assert.equal(created.kind, "project");
  if (created.kind !== "project") throw new Error("unreachable");
  const root = await realpath(join(ws, created.project.folder));
  return { ws, engine, scope, projectId: created.project.id, root };
}

function projectOf(response: GameEngineResponse) {
  assert.ok(response.kind === "project" || response.kind === "build" || response.kind === "saved");
  if (response.kind === "project") return response.project;
  if (response.kind === "build") return response.project;
  return response.project;
}

async function writeReplay(root: string, projectId: string, target: "web" | "console-style", frames = 120) {
  const core = (await import(`${join(root, "dist/core.mjs")}?case=${Math.random()}`)) as {
    createState(seed: number): unknown;
    step(state: unknown, input: { left: boolean; right: boolean; jump: boolean; start: boolean }): void;
    digest(state: unknown): number;
    encodeSave(state: unknown): Uint8Array;
  };
  const state = core.createState(7);
  const startBytes = Buffer.from(core.encodeSave(state)).toString("base64");
  const digests: number[] = [];
  const inputs: { frame: number; action: string; pressed: boolean }[] = [];
  const held = { left: false, right: false, jump: false, start: false };
  for (let frame = 1; frame <= frames; frame += 1) {
    if (frame === 10) {
      held.right = true;
      inputs.push({ frame, action: "right", pressed: true });
    }
    if (frame === 40) {
      held.right = false;
      inputs.push({ frame, action: "right", pressed: false });
    }
    core.step(state, held);
    digests.push(core.digest(state));
  }
  const replay = { version: 1, id: "replay-test-abc123", projectId, target, createdAt: new Date().toISOString(), seed: 7, frames, inputs, digests, startBytes, engineSha256: "0".repeat(64), mods: [] };
  await mkdir(join(root, ".orvlet/game/replays"), { recursive: true });
  await writeFile(join(root, ".orvlet/game/replays/replay-test-abc123.json"), JSON.stringify(replay));
  return { replay, state, digests };
}

test("a generated project builds with the local toolchain and its core is deterministic", async (t) => {
  const { ws, engine, scope, projectId, root } = await setup();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const project = projectOf(await engine.handle({ ...scope, request: { kind: "read", projectId } }));
  assert.equal(project.target, "web");
  assert.match(project.designSha256, /^[a-f0-9]{64}$/u);
  const check = await engine.handle({ ...scope, request: { kind: "check", projectId } });
  assert.equal(check.kind, "check");
  assert.equal(check.kind === "check" ? check.result.ok : false, true);
  const built = await engine.handle({ ...scope, request: { kind: "build", projectId } });
  assert.equal(built.kind, "build");
  if (built.kind !== "build") throw new Error("unreachable");
  assert.equal(built.result.ok, true);
  assert.equal(built.result.stage, "done");
  const game = await readFile(join(root, "dist/game.js"), "utf8");
  assert.match(game, /__require\("src\/main"\)/u);
  assert.doesNotMatch(game, /^\s*import\s+/mu);
  const core = (await import(join(root, "dist/core.mjs"))) as { createState(seed: number): { frame: number; score: number }; step(state: unknown, input: unknown): void; digest(state: unknown): number; encodeSave(state: unknown): Uint8Array; decodeSave(bytes: Uint8Array): { frame: number; score: number } | null };
  const first = core.createState(7);
  const second = core.createState(7);
  for (let frame = 0; frame < 240; frame += 1) {
    core.step(first, { left: false, right: frame > 30, jump: frame % 60 === 0, start: false });
    core.step(second, { left: false, right: frame > 30, jump: frame % 60 === 0, start: false });
  }
  assert.equal(core.digest(first), core.digest(second), "two runs with the same inputs match");
  const bytes = core.encodeSave(first);
  assert.equal(bytes.length, 32);
  const restored = core.decodeSave(bytes);
  assert.equal(restored?.frame, first.frame);
  assert.equal(restored?.score, first.score);
  const damaged = Uint8Array.from(bytes);
  damaged[9] = (damaged[9] ?? 0) ^ 0xff;
  assert.equal(core.decodeSave(damaged), null, "a damaged checksum is refused");
});

test("replays run on every build and fail at the first diverging frame", async (t) => {
  const { ws, engine, scope, projectId, root } = await setup();
  t.after(() => rm(ws, { recursive: true, force: true }));
  assert.equal((await engine.handle({ ...scope, request: { kind: "build", projectId } })).kind, "build");
  const { replay } = await writeReplay(root, projectId, "web");
  const passing = await engine.handle({ ...scope, request: { kind: "build", projectId } });
  assert.equal(passing.kind, "build");
  assert.equal(passing.kind === "build" ? passing.result.ok : false, true);
  const corePath = join(root, "src/core.ts");
  await writeFile(corePath, (await readFile(corePath, "utf8")).replace("runSpeed: 132", "runSpeed: 150"));
  const failing = await engine.handle({ ...scope, request: { kind: "build", projectId } });
  assert.equal(failing.kind, "build");
  if (failing.kind !== "build") throw new Error("unreachable");
  assert.equal(failing.result.ok, false);
  assert.equal(failing.result.stage, "replays");
  assert.equal(failing.result.replayFailures[0]?.replayId, replay.id);
  assert.equal(failing.result.replayFailures[0]?.frame, 10);
  const results = await engine.handle({ ...scope, request: { kind: "runReplays", projectId } });
  assert.equal(results.kind, "replays");
  if (results.kind !== "replays") throw new Error("unreachable");
  assert.equal(results.results[0]?.ok, false);
  assert.equal(results.results[0]?.divergence?.frame, 10);
  await writeFile(corePath, (await readFile(corePath, "utf8")).replace("runSpeed: 150", "runSpeed: 132"));
  const repaired = await engine.handle({ ...scope, request: { kind: "build", projectId } });
  assert.equal(repaired.kind === "build" ? repaired.result.ok : false, true);
});

test("a save is padded to the target media and reads back", async (t) => {
  const { ws, engine, scope, projectId, root } = await setup("console-style");
  t.after(() => rm(ws, { recursive: true, force: true }));
  assert.equal((await engine.handle({ ...scope, request: { kind: "build", projectId } })).kind, "build");
  const core = (await import(join(root, "dist/core.mjs"))) as { createState(seed: number): unknown; encodeSave(state: unknown): Uint8Array; digest(state: unknown): number };
  const state = core.createState(7);
  const bytes = Buffer.from(core.encodeSave(state)).toString("base64");
  const saved = await engine.handle({ ...scope, request: { kind: "writeSave", projectId, slot: "auto", bytesBase64: bytes, stateDigest: core.digest(state) } });
  assert.equal(saved.kind, "saved");
  if (saved.kind !== "saved") throw new Error("unreachable");
  assert.equal(saved.save.backend, "cartridge-sram");
  assert.equal(Buffer.from(saved.save.bytesBase64, "base64").length, 8 * 1024);
  assert.equal(saved.project.saves[0]?.bytes, 8 * 1024);
  const read = await engine.handle({ ...scope, request: { kind: "readSave", projectId, slot: "auto" } });
  assert.equal(read.kind, "save");
  assert.equal(read.kind === "save" ? read.save?.stateDigest : 0, core.digest(state));
});

test("the preview server serves only this run's dist on loopback", async (t) => {
  const { ws, engine, scope, projectId } = await setup();
  t.after(() => rm(ws, { recursive: true, force: true }));
  assert.equal((await engine.handle({ ...scope, request: { kind: "build", projectId } })).kind, "build");
  const played = await engine.handle({ ...scope, request: { kind: "play", projectId } });
  assert.equal(played.kind, "play");
  if (played.kind !== "play") throw new Error("unreachable");
  const url = played.view.url;
  assert.ok(url);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /STAR RUNNER/u);
  const base = new URL(url);
  const token = base.pathname.split("/")[2];
  const version = await fetch(`${base.origin}/r/${token}/api/version`);
  assert.equal(version.status, 200);
  assert.equal(((await version.json()) as { generation: number }).generation, 1);
  const denied = await fetch(`${base.origin}/r/not-the-token/index.html`);
  assert.equal(denied.status, 403);
  const outside = await fetch(`${base.origin}/r/${token}/../project.json`);
  assert.ok([403, 404].includes(outside.status));
  const stopped = await engine.handle({ ...scope, request: { kind: "stop", projectId, runId: played.view.run.runId } });
  assert.equal(stopped.kind, "stopped");
  assert.equal(stopped.kind === "stopped" ? stopped.run.state : "", "stopped");
  await assert.rejects(() => engine.handle({ ...scope, request: { kind: "stop", projectId } }), /not running|active/u);
});

test("the hardware checker refuses the build with the exact asset and frame", async (t) => {
  const { ws, engine, scope, projectId, root } = await setup("console-style");
  t.after(() => rm(ws, { recursive: true, force: true }));
  const scenePath = join(root, "assets/scene.json");
  const scene = JSON.parse(await readFile(scenePath, "utf8")) as { frames: { sprites: unknown[] }[]; palettes: { colors: string[] }[] };
  scene.frames[0]!.sprites = Array.from({ length: 14 }, (_, index) => ({ id: `boss-${index}`, asset: "assets/boss.png", x: index, y: 100, w: 8, h: 8, palette: "sky" }));
  scene.palettes[0]!.colors = ["#000000", "#111111", "#222222", "#333333", "#444444"];
  await writeFile(scenePath, JSON.stringify(scene));
  const checked = await engine.handle({ ...scope, request: { kind: "check", projectId } });
  assert.equal(checked.kind, "check");
  if (checked.kind !== "check") throw new Error("unreachable");
  assert.equal(checked.result.ok, false);
  const scanlines = checked.result.violations.filter((entry) => entry.rule === "sprites-per-scanline");
  assert.ok(scanlines.length > 0);
  assert.equal(scanlines[0]?.asset, "assets/boss.png");
  assert.equal(scanlines[0]?.frame, "idle");
  assert.equal(scanlines[0]?.scanline, 100);
  const refused = await engine.handle({ ...scope, request: { kind: "build", projectId } });
  assert.equal(refused.kind, "build");
  if (refused.kind !== "build") throw new Error("unreachable");
  assert.equal(refused.result.ok, false);
  assert.equal(refused.result.stage, "constraints");
  assert.ok(refused.result.violations.length > 0);
});

test("export writes a static site that needs no server", async (t) => {
  const { ws, engine, scope, projectId, root } = await setup();
  t.after(() => rm(ws, { recursive: true, force: true }));
  assert.equal((await engine.handle({ ...scope, request: { kind: "build", projectId } })).kind, "build");
  const exported = await engine.handle({ ...scope, request: { kind: "export", projectId } });
  assert.equal(exported.kind, "export");
  if (exported.kind !== "export") throw new Error("unreachable");
  assert.ok(exported.path.startsWith(join(root, "export")));
  const html = await readFile(join(exported.path, "index.html"), "utf8");
  assert.match(html, /script src="\.\/game\.js"/u);
  const game = await readFile(join(exported.path, "game.js"), "utf8");
  assert.doesNotMatch(game, /^\s*import\s+/mu, "the export is a classic script, so file:// works");
  assert.match(await readFile(join(exported.path, "PLAY-OFFLINE.txt"), "utf8"), /no server or network/u);
});
