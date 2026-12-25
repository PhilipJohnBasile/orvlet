// Run with: pnpm exec tsx --test packages/services/test/gamePlaytestHost.row1529.test.ts
// The Godot playtest-and-repair loop on the Local Host (specs/game-engine-playtest-loop.md, "In the
// app", row 1529), step by step through the real request path, against the protocol double in
// tests/fixtures/godot-double (wrapped so each run records its HOME). Real-engine evidence is the
// Electron run in tests/fixtures/game-playtest-real-app.row1529.mjs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { GamePlaytestRequest, GamePlaytestResponse, GamePlaytestSession } from "@orvlet/shared/game-playtest-service";
import { createGamePlaytest } from "../src/game-playtest/gamePlaytestHost.js";

const FIXTURE = fileURLToPath(new URL("../../../tests/fixtures/godot-project/", import.meta.url));
const DOUBLE = fileURLToPath(new URL("../../../tests/fixtures/godot-double/godot", import.meta.url));
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

async function fixture(t: test.TestContext, options: { sleepMs?: number; godotVersion?: string; projectSeries?: string } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-game-playtest-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  const project = join(workspace, "game");
  await mkdir(workspace, { recursive: true });
  await cp(FIXTURE, project, { recursive: true });
  if (options.projectSeries) {
    const marker = await readFile(join(project, "project.godot"), "utf8");
    await writeFile(join(project, "project.godot"), marker.replace('"4.4"', `"${options.projectSeries}"`));
  }
  const homes = join(base, "homes.log");
  // The engine binary the user names: the double, recording the HOME each run had.
  const binary = join(base, "godot");
  await writeFile(
    binary,
    `#!/bin/sh\necho "$HOME" >> "${homes}"\n${options.sleepMs ? `export GODOT_DOUBLE_SLEEP_MS=${options.sleepMs}\n` : ""}${options.godotVersion ? `export GODOT_DOUBLE_VERSION=${options.godotVersion}\n` : ""}exec "${process.execPath}" "${DOUBLE}" "$@"\n`,
  );
  await chmod(binary, 0o755);
  const dataRoot = join(base, "data", "game-playtest", "v1");
  const make = () =>
    createGamePlaytest(async ({ taskId }) => taskId === "task-1", {
      rootDir: () => dataRoot,
      env: () => ({ PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "en_US.UTF-8" }),
    });
  let host = make();
  const call = <T extends GamePlaytestResponse>(request: GamePlaytestRequest, taskId = "task-1") => host.handle({ taskId, workspacePath: workspace, request }) as Promise<T>;
  const session = async (request: GamePlaytestRequest) => (await call<Extract<GamePlaytestResponse, { kind: "session" }>>(request)).session;
  return { base, workspace, project, binary, homes, dataRoot, call, session, restart: () => (host = make()) };
}

test("start → defect → proposal reviewed → reject changes nothing → approve applies and the repeat run verifies", async (t) => {
  const f = await fixture(t);
  const status = await f.call<Extract<GamePlaytestResponse, { kind: "status" }>>({ kind: "status", binaryPath: f.binary });
  assert.deepEqual(status.binary, { ok: true, path: f.binary, source: "explicit" });
  assert.deepEqual(status.supported.godot, ["4.8+", "4.4"]);
  const original = await readFile(join(f.project, "player.gd"));

  const first = await f.session({ kind: "start", projectRoot: f.project, binaryPath: f.binary });
  assert.equal(first.state, "defect-observed", first.detail);
  assert.equal(first.binary?.version, "4.4.1");
  assert.equal(first.runs.length, 1);
  assert.equal(first.runs[0]!.state, "completed");
  assert.equal(first.runs[0]!.exitCode, 1);
  assert.deepEqual(first.runs[0]!.defects.map((defect) => defect.defectId), ["body-never-moves"]);
  assert.equal(first.workspace, f.workspace);
  assert.equal(first.taskId, "task-1");

  // A proposal is a reviewed before/after; nothing changes until approved.
  const replacement = join(f.base, "player.fixed.gd");
  await cp(join(FIXTURE, "player.fixed.gd"), replacement);
  await assert.rejects(f.call({ kind: "decideRepair", sessionId: first.id, approve: true }), /No repair is waiting/u);
  await assert.rejects(f.call({ kind: "proposeRepair", sessionId: first.id, path: "project.godot", replacementFile: replacement }), /never rewritten/u);
  await assert.rejects(f.call({ kind: "proposeRepair", sessionId: first.id, path: "../outside.gd", replacementFile: replacement }), /inside the game project|no file/u);
  const proposed = await f.session({ kind: "proposeRepair", sessionId: first.id, path: "res://player.gd", replacementFile: replacement });
  assert.equal(proposed.state, "awaiting-approval");
  assert.equal(proposed.proposal?.beforeSha256, sha(original));
  assert.equal(proposed.proposal?.before, original.toString("utf8"));
  assert.equal(proposed.proposal?.after, await readFile(replacement, "utf8"));
  assert.deepEqual(await readFile(join(f.project, "player.gd")), original, "a proposal changes nothing");
  const rejected = await f.session({ kind: "decideRepair", sessionId: first.id, approve: false });
  assert.equal(rejected.state, "repair-rejected");
  assert.deepEqual(await readFile(join(f.project, "player.gd")), original, "a rejection changes nothing");
  assert.equal(rejected.runs.length, 1, "no repeat run after a rejection");

  await f.session({ kind: "proposeRepair", sessionId: first.id, path: "player.gd", replacementFile: replacement });
  const verified = await f.session({ kind: "decideRepair", sessionId: first.id, approve: true });
  assert.equal(verified.state, "repair-verified", verified.detail);
  assert.deepEqual(verified.verification, { ok: true });
  assert.equal(verified.runs.length, 2);
  assert.notEqual(verified.runs[1]!.runId, verified.runs[0]!.runId);
  assert.equal(verified.runs[1]!.exitCode, 0);
  assert.deepEqual(verified.runs[1]!.defects, []);
  assert.equal(await readFile(join(f.project, "player.gd"), "utf8"), await readFile(replacement, "utf8"));
  assert.deepEqual(await readFile(verified.edit!.checkpointPath!), original, "the checkpoint keeps the original bytes");
  // Every engine process ran with HOME in the session's private folder.
  const homes = (await readFile(f.homes, "utf8")).trim().split("\n");
  assert.ok(homes.length >= 3);
  assert.ok(homes.every((home) => home === join(f.dataRoot, first.id, "home")), homes.join(", "));
  const listed = await f.call<Extract<GamePlaytestResponse, { kind: "sessions" }>>({ kind: "list" });
  assert.deepEqual(listed.sessions.map((entry) => [entry.id, entry.state]), [[first.id, "repair-verified"]]);
  // Persisted, and readable after a restart.
  f.restart();
  const read = (await f.call<Extract<GamePlaytestResponse, { kind: "session" }>>({ kind: "read", sessionId: first.id })).session;
  assert.equal(read.state, "repair-verified");
});

test("a stale script refuses the approved edit and keeps the user's bytes", async (t) => {
  const f = await fixture(t);
  const first = await f.session({ kind: "start", projectRoot: f.project, binaryPath: f.binary });
  const replacement = join(f.base, "fix.gd");
  await cp(join(FIXTURE, "player.fixed.gd"), replacement);
  await f.session({ kind: "proposeRepair", sessionId: first.id, path: "player.gd", replacementFile: replacement });
  await writeFile(join(f.project, "player.gd"), "# the user edited this meanwhile\n");
  const refused = await f.session({ kind: "decideRepair", sessionId: first.id, approve: true });
  assert.equal(refused.state, "edit-refused");
  assert.equal(await readFile(join(f.project, "player.gd"), "utf8"), "# the user edited this meanwhile\n");
});

test("refusals: no binary, a project outside the workspace, another task, a version mismatch", async (t) => {
  const f = await fixture(t);
  const none = await f.session({ kind: "start", projectRoot: f.project, binaryPath: join(f.base, "missing-godot") });
  assert.equal(none.state, "refused");
  assert.match(none.detail, /No Godot binary was found/u);
  assert.equal(none.runs.length, 0);
  const outside = join(f.base, "elsewhere");
  await cp(FIXTURE, outside, { recursive: true });
  await assert.rejects(f.call({ kind: "start", projectRoot: outside, binaryPath: f.binary }), /inside this task's project folder/u);
  await assert.rejects(f.call({ kind: "list" }, "stranger"), /does not belong/u);
  await writeFile(join(f.project, "project.godot"), (await readFile(join(f.project, "project.godot"), "utf8")).replace('"4.4"', '"4.3"'));
  const mismatch = await f.session({ kind: "start", projectRoot: f.project, binaryPath: f.binary });
  assert.equal(mismatch.state, "refused");
  assert.match(mismatch.detail, /4\.3/u);
});

test("cancel stops the running engine; a second start is refused meanwhile; a restart marks a left-over run interrupted", async (t) => {
  const f = await fixture(t, { sleepMs: 4_000 });
  const running = f.session({ kind: "start", projectRoot: f.project, binaryPath: f.binary });
  let sessionId = "";
  for (let attempt = 0; attempt < 100 && !sessionId; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const listed = await f.call<Extract<GamePlaytestResponse, { kind: "sessions" }>>({ kind: "list" });
    const live = listed.sessions.find((entry) => entry.state === "first-run" && entry.binary);
    if (live) sessionId = live.id;
  }
  assert.ok(sessionId, "the running session is listed");
  await assert.rejects(f.call({ kind: "start", projectRoot: f.project, binaryPath: f.binary }), /already running/u);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const cancelled = await f.call<Extract<GamePlaytestResponse, { kind: "cancelled" }>>({ kind: "cancel", sessionId });
  assert.equal(cancelled.cancelled, true);
  const ended: GamePlaytestSession = await running;
  assert.equal(ended.state, "cancelled");
  assert.equal(ended.runs[0]!.state, "cancelled");
  assert.equal(await readFile(join(f.project, "player.gd"), "utf8"), await readFile(join(FIXTURE, "player.gd"), "utf8"));

  // A session file left in a running state (the Host stopped) becomes interrupted on the next load.
  const leftOver: GamePlaytestSession = { ...ended, id: "gp-0000beef", state: "repeat-run", detail: "running" };
  await mkdir(join(f.dataRoot, leftOver.id), { recursive: true });
  await writeFile(join(f.dataRoot, leftOver.id, "session.json"), JSON.stringify(leftOver));
  f.restart();
  const read = (await f.call<Extract<GamePlaytestResponse, { kind: "session" }>>({ kind: "read", sessionId: leftOver.id })).session;
  assert.equal(read.state, "interrupted");
  assert.match(read.detail, /not replayed/u);
});

test("Godot 4.8+ host loop verifies a 4.8 project and refuses undeclared 4.7", async (t) => {
  const f = await fixture(t, { godotVersion: "4.8.stable.official.double", projectSeries: "4.8" });
  const first = await f.session({ kind: "start", projectRoot: f.project, binaryPath: f.binary });
  assert.equal(first.state, "defect-observed", first.detail);
  assert.equal(first.binary?.version, "4.8");
  const replacement = join(f.base, "player.fixed.gd");
  await cp(join(FIXTURE, "player.fixed.gd"), replacement);
  await f.session({ kind: "proposeRepair", sessionId: first.id, path: "player.gd", replacementFile: replacement });
  const verified = await f.session({ kind: "decideRepair", sessionId: first.id, approve: true });
  assert.equal(verified.state, "repair-verified", verified.detail);

  const f47 = await fixture(t, { godotVersion: "4.7.stable.official.double", projectSeries: "4.7" });
  const refused = await f47.session({ kind: "start", projectRoot: f47.project, binaryPath: f47.binary });
  assert.equal(refused.state, "refused");
  assert.match(refused.detail, /4\.7/u);
});
