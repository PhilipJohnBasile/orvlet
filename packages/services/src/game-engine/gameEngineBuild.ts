// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Game engine builds and the replay regression gate (specs/game-engine-mode.md, rows 2845, 2876,
// 2879): constraints first, then the local TypeScript build, then every recorded
// replay through the same fixed-step core. A divergence fails the build at the exact frame.
import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkSceneConstraints,
  gameReplaySchema,
  gameSceneSchema,
  gameLevelSchema,
  hardwareProfile,
  levelDigest,
  type GameBuildRecord,
  type GameConstraintResult,
  type GameProject,
  type GameReplay,
  type GameReplayResult,
} from "@orvlet/shared/game-engine-mode";
import { appendLog, hashDirectory, sha256, writeAtomic, type GameEngineOptions } from "./gameEngineStore.js";
import { bundleCore, bundleGame } from "./gameEngineBundle.js";
import { buildKernel, loadKernel } from "./gameEngineKernel.js";

export interface BuildOutcome {
  build: GameBuildRecord;
  /** `true` only when constraints, the bundle and every replay passed. */
  ok: boolean;
  distDir: string;
}

export async function readScene(root: string) {
  const path = join(root, "assets/scene.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error("assets/scene.json is missing or is not valid JSON.");
  }
  const result = gameSceneSchema.safeParse(parsed);
  if (!result.success) throw new Error(`assets/scene.json is not a version-1 scene: ${result.error.issues[0]?.path.join(".") ?? ""} ${result.error.issues[0]?.message ?? ""}`.trim());
  return result.data;
}

export async function checkProject(root: string, project: GameProject): Promise<GameConstraintResult> {
  const scene = await readScene(root);
  const profile = hardwareProfile(project.hardwareProfile);
  return checkSceneConstraints(scene, profile);
}

function buildMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function bundle(root: string, outDir: string, log: (line: string) => Promise<void>): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await log(`local TypeScript stripper: src/main.ts -> ${outDir}/game.js`);
  await bundleGame(root, outDir);
  await log(`portable core: src/core.ts -> ${outDir}/core.mjs`);
  await bundleCore(root, join(outDir, "core.mjs"));
  const kernel = await buildKernel(root, outDir);
  await log(kernel.message);
  await cp(join(root, "index.html"), join(outDir, "index.html"));
  await cp(join(root, "mods"), join(outDir, "mods"), { recursive: true });
  await cp(join(root, "assets"), join(outDir, "assets"), { recursive: true }).catch(() => undefined);
  // The generated atlas travels inside the bundle so the game shows its own art even from file://
  // (the standalone macOS export and the static export have no loopback server).
  const manifest = await readFile(join(root, "assets/assets.json"), "utf8").catch(() => null);
  const atlas = await readFile(join(root, "assets/atlas.png")).catch(() => null);
  if (manifest && atlas) {
    await writeFile(join(outDir, "atlas.js"), `window.__ORVLET_ATLAS = ${JSON.stringify({ manifest: JSON.parse(manifest), pngBase64: atlas.toString("base64") })};\n`, "utf8");
    await log(`embedded the generated atlas (${atlas.length} PNG bytes) for offline play`);
  }
  await log("copied index.html, mods and assets");
}

async function swapDist(projectRoot: string, outDir: string): Promise<void> {
  const dist = join(projectRoot, "dist");
  const previous = join(projectRoot, ".orvlet/game/dist-previous");
  await rm(previous, { recursive: true, force: true });
  await rename(dist, previous).catch(() => undefined);
  await rename(outDir, dist);
  await rm(previous, { recursive: true, force: true });
}

export async function buildProject(
  projectRoot: string,
  project: GameProject,
  options: GameEngineOptions,
  reason: "manual" | "edit" = "manual",
): Promise<BuildOutcome> {
  const now = options.now ?? (() => new Date().toISOString());
  const buildId = `build-${randomUUID().replace(/-/gu, "").slice(0, 8)}`;
  const buildDir = join(projectRoot, ".orvlet/game/builds", buildId);
  const logPath = join(buildDir, "build.log");
  const startedAt = now();
  const started = Date.now();
  const distDir = join(projectRoot, "dist");
  const log = (line: string) => appendLog(logPath, `[${now()}] ${line}`);
  const finish = async (stage: GameBuildRecord["stage"], ok: boolean, message: string, extra: Partial<GameBuildRecord> = {}): Promise<BuildOutcome> => {
    const endedAt = now();
    const build: GameBuildRecord = {
      id: buildId,
      stage,
      ok,
      message,
      startedAt,
      endedAt,
      durationMs: Date.now() - started,
      digest: null,
      logPath,
      violations: [],
      replayFailures: [],
      files: [],
      ...extra,
    };
    await log(message);
    return { build, ok, distDir };
  };
  await mkdir(buildDir, { recursive: true });
  await log(`build ${buildId} (${reason}) for ${project.name} target ${project.target}`);
  try {
    const constraints = await checkProject(projectRoot, project);
    if (!constraints.ok) {
      await log(`constraints refused: ${constraints.violations.length} violation(s)`);
      return finish("constraints", false, `The ${constraints.profileLabel} hardware check found ${constraints.violations.length} violation(s); the build did not run.`, { violations: constraints.violations });
    }
    await log(`constraints passed (${constraints.profileLabel}, ${constraints.checked.maxSpritesPerScanline} sprites/scanline, ${constraints.checked.romBytes} ROM bytes)`);
    const staging = join(buildDir, "dist");
    await bundle(projectRoot, staging, log);
    await swapDist(projectRoot, staging);
    const level = gameLevelSchema.safeParse(JSON.parse(await readFile(join(projectRoot, "assets/levels/level-1.json"), "utf8").catch(() => "null")));
    if (level.success) project.levelDigest = levelDigest(level.data);
    const manifest = await readFile(join(projectRoot, "assets/assets.json"), "utf8").catch(() => null);
    if (manifest) {
      try {
        const parsed = JSON.parse(manifest) as { source?: string };
        if (parsed.source === "engine-image-model" || parsed.source === "procedural-local") project.assetSource = parsed.source;
      } catch {
        // The build still runs; the asset manifest is checked by the editor and asset requests.
      }
    }
    const files = (await readdir(distDir)).sort();
    await log(`dist: ${files.join(", ")}`);
    const replays = await listReplayRecords(projectRoot);
    if (replays.length > 0) await log(`replay gate: ${replays.length} recording(s)`);
    const replayFailures: GameBuildRecord["replayFailures"] = [];
    const results = await verifyReplays(distDir, replays);
    for (const result of results) {
      if (result.ok) {
        await log(`replay ${result.replayId}: ${result.frames} frames match`);
      } else {
        const divergence = result.divergence;
        const message = divergence
          ? `replay ${result.replayId} diverged at frame ${divergence.frame}: expected digest ${divergence.expected}, got ${divergence.actual}`
          : `replay ${result.replayId} did not run`;
        replayFailures.push({ replayId: result.replayId, frame: divergence?.frame ?? 0, message });
        await log(message);
      }
    }
    const digest = await hashDirectory(distDir);
    if (replayFailures.length > 0) {
      return finish("replays", false, `${replayFailures.length} replay regression test(s) failed; the build is not usable until the game is fixed or the replay is re-recorded.`, { replayFailures, digest, files });
    }
    return finish("done", true, `Build ${buildId} is ready (${files.length} files, ${replays.length} replay(s) passed).`, { digest, files });
  } catch (error) {
    const message = buildMessage(error);
    return finish("build", false, `Build failed: ${message}`);
  }
}

export async function listReplayRecords(root: string): Promise<GameReplay[]> {
  const folder = join(root, ".orvlet/game/replays");
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const replays: GameReplay[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const parsed = await readFile(join(folder, entry.name), "utf8").then((text) => JSON.parse(text) as unknown).catch(() => null);
    const result = gameReplaySchema.safeParse(parsed);
    if (result.success) replays.push(result.data);
  }
  return replays.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function writeReplayRecord(root: string, replay: GameReplay): Promise<string> {
  const path = join(root, ".orvlet/game/replays", `${replay.id}.json`);
  await mkdir(join(root, ".orvlet/game/replays"), { recursive: true });
  await writeAtomic(path, `${JSON.stringify(replay, null, 2)}\n`);
  return path;
}

interface CoreModule {
  createState(seed: number): unknown;
  step(state: unknown, input: { left: boolean; right: boolean; jump: boolean; start: boolean }): unknown;
  digest(state: unknown): number;
  encodeSave(state: unknown): Uint8Array;
  decodeSave(bytes: Uint8Array): unknown;
  [key: string]: unknown;
}

/** Runs one recording through the built core and reports the first frame that differs. */
export async function verifyReplay(corePath: string, replay: GameReplay, kernelPath?: string): Promise<GameReplayResult> {
  const started = Date.now();
  const version = sha256(await readFile(corePath).catch(() => Buffer.alloc(0)));
  const core = (await import(`${pathToFileURL(corePath).href}?v=${version}`)) as unknown as CoreModule;
  // The wasm kernel is enabled per run so one replay can be checked on both physics backends.
  const useKernel = core.useKernel as ((kernel: unknown) => void) | undefined;
  useKernel?.(kernelPath ? await loadKernel(kernelPath) : null);
  const restored = replay.startBytes ? core.decodeSave(Buffer.from(replay.startBytes, "base64")) : null;
  const state = restored ?? core.createState(replay.seed);
  const byFrame = new Map<number, typeof replay.inputs>();
  for (const input of replay.inputs) {
    const list = byFrame.get(input.frame) ?? [];
    if (list.length < 64) list.push(input);
    byFrame.set(input.frame, list);
  }
  const held = { left: false, right: false, jump: false, start: false };
  let matched = 0;
  for (let frame = 1; frame <= replay.frames; frame += 1) {
    for (const input of byFrame.get(frame) ?? []) held[input.action] = input.pressed;
    core.step(state, held);
    const actual = core.digest(state);
    const expected = replay.digests[frame - 1];
    if (actual !== expected) {
      return {
        ok: false,
        replayId: replay.id,
        frames: replay.frames,
        matchedFrames: matched,
        divergence: expected === undefined ? { frame, expected: -1, actual } : { frame, expected, actual },
        finalScore: Number((state as { score?: number }).score ?? 0),
        durationMs: Date.now() - started,
      };
    }
    matched += 1;
  }
  return { ok: true, replayId: replay.id, frames: replay.frames, matchedFrames: matched, finalScore: Number((state as { score?: number }).score ?? 0), durationMs: Date.now() - started };
}

export async function verifyReplays(distDir: string, replays: readonly GameReplay[]): Promise<GameReplayResult[]> {
  const results: GameReplayResult[] = [];
  const kernelPath = join(distDir, "kernel.wasm");
  const hasKernel = await stat(kernelPath).then(() => true, () => false);
  const parity: { replayId: string; frames: number; ts: boolean; wasm: boolean }[] = [];
  for (const replay of replays) {
    const ts = await verifyReplay(join(distDir, "core.mjs"), replay);
    if (!hasKernel) {
      results.push(ts);
      continue;
    }
    // With the kernel built, the replay must also match on the WebAssembly physics (identical digests, frame by frame).
    const wasm = await verifyReplay(join(distDir, "core.mjs"), replay, kernelPath);
    parity.push({ replayId: replay.id, frames: replay.frames, ts: ts.ok, wasm: wasm.ok });
    results.push(ts.ok && !wasm.ok ? { ...wasm, divergence: wasm.divergence } : ts);
  }
  if (hasKernel) await writeFile(join(distDir, "wasm-parity.json"), `${JSON.stringify({ version: 1, kernel: "kernel.wasm", replays: parity }, null, 2)}\n`, "utf8");
  return results;
}

/** Copies the built static site to a folder that plays offline from file://. */
export async function exportStaticSite(root: string, name: string): Promise<{ path: string; files: number }> {
  const destination = join(root, "export", name);
  await rm(destination, { recursive: true, force: true });
  await cp(join(root, "dist"), destination, { recursive: true });
  await writeFile(
    join(destination, "PLAY-OFFLINE.txt"),
    "Open index.html in any modern browser. The game, mods and scene are local; no server or network is used.\n",
    "utf8",
  );
  const files = await readdir(destination);
  return { path: destination, files: files.length };
}
