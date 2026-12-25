// specs/auto-commit.md: automatic commits after agent turns on a real repository. The turn events
// are the Host's own (turn started, turn ended); the files are changed on disk like an agent's edits,
// the commit message comes from the Host's generator with a scripted model answer (no model server).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { isTurnStartTransition } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import {
  bindAutoCommitToTaskIndex,
  createAutoCommitEngine,
  createAutoCommitStore,
  type AutoCommitEngine,
} from "../src/git/autoCommitService.js";
import type { OrvletTaskIndexTerminalEvent } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import { GitCommitMessageGenerator } from "../src/git/gitCommitMessageGenerator.js";
import { createGitService } from "../src/git/gitService.js";
import { testCheckSandbox } from "./fixtures/checkSandbox.js";
import { commitFiles, git, initRepo, log, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

function scriptedGenerator(answer: string) {
  return new GitCommitMessageGenerator({
    currentModelProvider: { readCurrentModel: async () => ({ providerId: "scripted", modelId: "m" }) },
    textGenerator: { generateText: async (params) => ({ text: answer, selection: params.selection }) },
  });
}

test("a turn start is running after new, draft or finished", () => {
  assert.equal(isTurnStartTransition(undefined, { phase: "running" }), true);
  assert.equal(isTurnStartTransition({ phase: "draft" }, { phase: "running" }), true);
  assert.equal(isTurnStartTransition({ phase: "completedSuccess" }, { phase: "running" }), true);
  assert.equal(isTurnStartTransition({ phase: "running" }, { phase: "running" }), false);
  assert.equal(isTurnStartTransition({ phase: "completedSuccess" }, { phase: "completedSuccess" }), false);
});

test("an opted-in project gets one verified Conventional Commit of exactly the files its turn changed", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-auto-commit-");
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    await commitFiles(repo, "initial", { "src/a.ts": "export const a = 1;\n", "notes.md": "notes\n" });
    // The user already had an unrelated uncommitted change before the turn.
    await writeFile(join(repo, "notes.md"), "user notes\n");
    const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
    const service = createGitService({ autoCommitStore: store });
    const workspace = { workspacePath: repo };
    assert.equal((await service.getAutoCommit(workspace)).settings.enabled, false);
    await service.setAutoCommit({ ...workspace, settings: { enabled: true, verifyCommand: "grep -q 'a = 2' src/a.ts" } });
    const engine = createAutoCommitEngine({ store, model: scriptedGenerator("feat(a): raise a to two"), sandbox: testCheckSandbox() });
    const target = { ...workspace, sessionId: "task-1" };

    // Turn 1: the agent edits src/a.ts and adds src/b.ts; the check passes.
    engine.turnStarted(target);
    await engine.turnStartRecorded(target);
    await writeFile(join(repo, "src/a.ts"), "export const a = 2;\n");
    await writeFile(join(repo, "src/b.ts"), "export const b = 3;\n");
    const committed = await engine.turnEnded(target, true);
    assert.equal(committed?.status, "committed", committed?.message);
    assert.deepEqual(committed?.files.sort(), ["src/a.ts", "src/b.ts"]);
    assert.deepEqual(await log(repo), ["feat(a): raise a to two", "initial"]);
    assert.deepEqual((await git(repo, "show", "--name-only", "--format=", "HEAD")).split("\n").sort(), ["src/a.ts", "src/b.ts"]);
    // The user's own change stays uncommitted and the index agrees with the new commit.
    assert.equal(await git(repo, "status", "--porcelain"), "M notes.md");
    assert.equal(await readFile(join(repo, "notes.md"), "utf8"), "user notes\n");

    // Turn 2: the check fails, nothing is committed.
    engine.turnStarted(target);
    await engine.turnStartRecorded(target);
    await writeFile(join(repo, "src/a.ts"), "export const a = 5;\n");
    const failed = await engine.turnEnded(target, true);
    assert.equal(failed?.status, "verification-failed");
    assert.equal((await log(repo)).length, 2);

    // Turn 3: an interrupted turn is skipped.
    engine.turnStarted(target);
    await engine.turnStartRecorded(target);
    await writeFile(join(repo, "src/c.ts"), "export const c = 1;\n");
    assert.equal((await engine.turnEnded(target, false))?.status, "skipped");

    // The history is kept for Settings → Git, newest first.
    const state = await service.getAutoCommit(workspace);
    assert.deepEqual(state.recent.map((entry) => entry.status), ["skipped", "verification-failed", "committed"]);

    // Turned off: nothing is recorded or committed.
    await service.setAutoCommit({ ...workspace, settings: { enabled: false } });
    engine.turnStarted(target);
    await writeFile(join(repo, "src/d.ts"), "x\n");
    assert.equal(await engine.turnEnded(target, true), null);
    assert.equal((await log(repo)).length, 2);

    // A model answer that is not a Conventional Commit falls back to a plain chore message.
    await service.setAutoCommit({ ...workspace, settings: { enabled: true } });
    const plain = createAutoCommitEngine({ store, model: scriptedGenerator("I updated some files for you.") });
    plain.turnStarted(target);
    await plain.turnStartRecorded(target);
    await writeFile(join(repo, "src/e.ts"), "e\n");
    const fallback = await plain.turnEnded(target, true);
    assert.equal(fallback?.status, "committed");
    assert.match((await log(repo))[0]!, /^chore\(agent\): update /u);

    // Remote workspaces are refused.
    await assert.rejects(
      service.setAutoCommit({ workspacePath: repo, workspaceIdentity: "remote:ssh:host:/x", settings: { enabled: true } }),
      /local projects only/u,
    );
  } finally {
    restore();
    await temp.cleanup();
  }
});

test("the TaskIndex event binding starts and settles automatic commits", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-auto-commit-events-");
  const turnStarted = new Emitter<{ target: { workspacePath: string; sessionId: string } }>();
  const terminal = new Emitter<OrvletTaskIndexTerminalEvent>();
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    await commitFiles(repo, "initial", { "src/a.ts": "export const a = 1;\n" });
    const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
    await store.setSettings({ workspacePath: repo }, { enabled: true });
    const engine = createAutoCommitEngine({
      store,
      model: scriptedGenerator("fix(a): update the value"),
    });
    const pendingEnds: Array<ReturnType<AutoCommitEngine["turnEnded"]>> = [];
    const observedEngine: Pick<AutoCommitEngine, "turnStarted" | "turnEnded"> = {
      turnStarted: (target) => engine.turnStarted(target),
      turnEnded: (target, succeeded) => {
        const pending = engine.turnEnded(target, succeeded);
        pendingEnds.push(pending);
        return pending;
      },
    };
    bindAutoCommitToTaskIndex(
      {
        onSessionTurnStarted: turnStarted.event,
        onSessionTerminalEvent: terminal.event,
      },
      observedEngine,
    );

    const successfulTarget = { workspacePath: repo, sessionId: "task-events-success" };
    turnStarted.fire({ target: successfulTarget });
    await engine.turnStartRecorded(successfulTarget);
    await writeFile(join(repo, "src/a.ts"), "export const a = 2;\n");
    terminal.fire({
      target: successfulTarget,
      kind: "turn.completed",
      phase: "completedSuccess",
    });
    const committed = await pendingEnds[0];
    assert.equal(committed?.status, "committed", committed?.message);
    assert.equal((await log(repo))[0], "fix(a): update the value");

    const failedTarget = { workspacePath: repo, sessionId: "task-events-failed" };
    turnStarted.fire({ target: failedTarget });
    await engine.turnStartRecorded(failedTarget);
    await writeFile(join(repo, "src/a.ts"), "export const a = 3;\n");
    terminal.fire({ target: failedTarget, kind: "turn.failed", phase: "error" });
    const skipped = await pendingEnds[1];
    assert.equal(skipped?.status, "skipped");
    assert.match(skipped?.message ?? "", /did not finish successfully/u);
    assert.deepEqual(await log(repo), ["fix(a): update the value", "initial"]);
    assert.equal(await readFile(join(repo, "src/a.ts"), "utf8"), "export const a = 3;\n");
  } finally {
    turnStarted.dispose();
    terminal.dispose();
    restore();
    await temp.cleanup();
  }
});

test("edits the user made before the turn, staged or not, stay out of the commit and in the index", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-auto-commit-wip-");
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    const lines = Array.from({ length: 8 }, (_, index) => `line${index + 1}`);
    await commitFiles(repo, "initial", { "a.ts": `${lines.join("\n")}\n`, "b.ts": "b\n" });
    // Staged work in a.ts and unstaged work in b.ts before the turn.
    await writeFile(join(repo, "a.ts"), `${["USER-WIP", ...lines.slice(1)].join("\n")}\n`);
    await git(repo, "add", "a.ts");
    await writeFile(join(repo, "b.ts"), "b user\n");
    const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
    await store.setSettings({ workspacePath: repo }, { enabled: true });
    const engine = createAutoCommitEngine({ store, model: scriptedGenerator("feat: agent edit") });
    const target = { workspacePath: repo, sessionId: "task-wip" };
    engine.turnStarted(target);
    await engine.turnStartRecorded(target);
    // The agent changes the last line of a.ts only.
    await writeFile(join(repo, "a.ts"), `${["USER-WIP", ...lines.slice(1, 7), "AGENT"].join("\n")}\n`);
    const result = await engine.turnEnded(target, true);
    assert.equal(result?.status, "committed", result?.message);
    assert.deepEqual(result?.files, ["a.ts"]);
    // The commit holds the agent's line and not the user's.
    assert.equal(await git(repo, "show", "HEAD:a.ts"), [...lines.slice(0, 7), "AGENT"].join("\n"));
    // The user's staged line is still staged, now on top of the agent's commit; b.ts is untouched.
    assert.equal(await git(repo, "show", ":a.ts"), ["USER-WIP", ...lines.slice(1, 7), "AGENT"].join("\n"));
    assert.equal(await git(repo, "status", "--porcelain"), "M  a.ts\n M b.ts");
    assert.equal(await readFile(join(repo, "b.ts"), "utf8"), "b user\n");
  } finally {
    restore();
    await temp.cleanup();
  }
});

test("committed bytes equal the files on disk: Latin-1 text and a large UTF-8 file", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-auto-commit-bytes-");
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    await commitFiles(repo, "initial", { "keep.txt": "k1\nk2\nk3\nk4\nk5\n" });
    // The user's diff settings must not change the internal patch.
    await git(repo, "config", "diff.noprefix", "true");
    await git(repo, "config", "diff.mnemonicPrefix", "true");
    await git(repo, "config", "diff.context", "0");
    await git(repo, "config", "diff.submodule", "log");
    const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
    await store.setSettings({ workspacePath: repo }, { enabled: true });
    const engine = createAutoCommitEngine({ store, model: scriptedGenerator("feat: bytes") });
    const target = { workspacePath: repo, sessionId: "task-bytes" };
    engine.turnStarted(target);
    await engine.turnStartRecorded(target);
    // Latin-1 (not UTF-8) and a >200 KB UTF-8 file full of multi-byte characters, so reads split them.
    const latin1 = Buffer.from("café naïve über\n".repeat(50), "latin1");
    const utf8 = Buffer.from(Array.from({ length: 70_000 }, (_, index) => `${index % 7 === 0 ? "\n" : ""}é€😀`).join(""), "utf8");
    assert.ok(utf8.length > 200 * 1024);
    await writeFile(join(repo, "latin1.txt"), latin1);
    await writeFile(join(repo, "big.txt"), utf8);
    // A modification in the middle of a file (a zero-context patch would not apply).
    await writeFile(join(repo, "keep.txt"), "k1\nk2\nK3\nk4\nk5\n");
    const result = await engine.turnEnded(target, true);
    assert.equal(result?.status, "committed", result?.message);
    const blob = (spec: string) => execFileSync("git", ["cat-file", "blob", spec], { cwd: repo, maxBuffer: 64 << 20 });
    assert.equal(Buffer.compare(blob("HEAD:latin1.txt"), latin1), 0, "Latin-1 bytes kept");
    assert.equal(Buffer.compare(blob("HEAD:big.txt"), utf8), 0, "UTF-8 bytes kept");
    assert.equal(Buffer.compare(blob(":latin1.txt"), latin1), 0, "the index holds the same bytes");
    assert.equal(blob("HEAD:keep.txt").toString("utf8"), "k1\nk2\nK3\nk4\nk5\n");
    assert.equal(await git(repo, "status", "--porcelain"), "");
  } finally {
    restore();
    await temp.cleanup();
  }
});

test("a turn that committed its changes itself is skipped with that reason", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-auto-commit-self-");
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    await commitFiles(repo, "initial", { "a.ts": "a\n" });
    const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
    await store.setSettings({ workspacePath: repo }, { enabled: true });
    const engine = createAutoCommitEngine({ store, model: scriptedGenerator("feat: x") });
    const target = { workspacePath: repo, sessionId: "task-self" };
    engine.turnStarted(target);
    await engine.turnStartRecorded(target);
    await commitFiles(repo, "the agent committed", { "a.ts": "a2\n" });
    const result = await engine.turnEnded(target, true);
    assert.equal(result?.status, "skipped");
    assert.match(result?.message ?? "", /committed its changes itself/u);
    assert.deepEqual(await log(repo), ["the agent committed", "initial"]);
  } finally {
    restore();
    await temp.cleanup();
  }
});

test("a validation checklist gates the automatic commit: every item must pass, in order (specs/auto-commit.md)", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-auto-commit-checklist-");
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    await commitFiles(repo, "initial", { "src/a.ts": "export const a = 1;\n", "schema.json": "{}\n" });
    const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
    const service = createGitService({ autoCommitStore: store });
    const workspace = { workspacePath: repo };
    await assert.rejects(
      service.setAutoCommit({ ...workspace, settings: { enabled: true, checklist: [{ name: "lint", command: "true" }, { name: "lint", command: "true" }] } }),
      /own name/u,
    );
    await assert.rejects(
      service.setAutoCommit({ ...workspace, settings: { enabled: true, checklist: [{ name: "Tests!", command: "true" }] } }),
      /lower-case/u,
    );
    await service.setAutoCommit({
      ...workspace,
      settings: {
        enabled: true,
        checklist: [
          { name: "schema", command: "grep -q '{' schema.json" },
          { name: "lint", command: "! grep -q TODO src/a.ts" },
          { name: "tests", command: "grep -q 'a = 2' src/a.ts" },
        ],
      },
    });
    const engine = createAutoCommitEngine({ store, model: scriptedGenerator("feat(a): raise a"), sandbox: testCheckSandbox() });
    const target = { ...workspace, sessionId: "task-2" };

    // The lint item fails: nothing is committed, and the tests item never ran.
    engine.turnStarted(target);
    await engine.turnStartRecorded(target);
    await writeFile(join(repo, "src/a.ts"), "export const a = 2; // TODO\n");
    const failed = await engine.turnEnded(target, true);
    assert.equal(failed?.status, "verification-failed");
    assert.match(failed?.message ?? "", /^The lint check exited with code 1; nothing was committed\./u);
    assert.deepEqual(failed?.checks?.map((check) => [check.name, check.status]), [
      ["schema", "passed"],
      ["lint", "failed"],
      ["tests", "not-run"],
    ]);
    assert.deepEqual(await log(repo), ["initial"]);

    // Every item passes: the commit is made and every item result is kept (the failed turn is undone first).
    await git(repo, "checkout", "--", "src/a.ts");
    engine.turnStarted(target);
    await engine.turnStartRecorded(target);
    await writeFile(join(repo, "src/a.ts"), "export const a = 2;\n");
    const committed = await engine.turnEnded(target, true);
    assert.equal(committed?.status, "committed", committed?.message);
    assert.deepEqual(committed?.checks?.map((check) => check.status), ["passed", "passed", "passed"]);
    assert.deepEqual(await log(repo), ["feat(a): raise a", "initial"]);
  } finally {
    restore();
    await temp.cleanup();
  }
});

test("a start recorded at input submission survives a late turn-start observation (fast agents)", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-auto-commit-submit-");
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    await commitFiles(repo, "initial", { "src/a.ts": "export const a = 1;\n" });
    const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
    await store.setSettings({ workspacePath: repo }, { enabled: true });
    const engine = createAutoCommitEngine({ store, model: scriptedGenerator("feat(a): fast edit") });
    const target = { workspacePath: repo, sessionId: "task-fast" };
    await engine.turnInputSubmitted(target);
    // The agent edits before the Host observes the turn start.
    await writeFile(join(repo, "src/a.ts"), "export const a = 2;\n");
    engine.turnStarted(target);
    const outcome = await engine.turnEnded(target, true);
    assert.equal(outcome?.status, "committed", outcome?.message);
    assert.deepEqual(outcome?.files, ["src/a.ts"]);
    // The next turn without a submission records at its observed start again.
    engine.turnStarted(target);
    await engine.turnStartRecorded(target);
    await writeFile(join(repo, "src/b.ts"), "b\n");
    assert.deepEqual((await engine.turnEnded(target, true))?.files, ["src/b.ts"]);
  } finally {
    restore();
    await temp.cleanup();
  }
});

/** A temporary repository with automatic commits on, and an engine over it. */
async function submissionFixture(prefix: string, storeDelayMs = 0) {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir(prefix);
  const repo = await initRepo(join(temp.path, "repo"));
  await commitFiles(repo, "initial", { "src/a.ts": "1\n" });
  const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
  await store.setSettings({ workspacePath: repo }, { enabled: true });
  const slowStore: typeof store = {
    ...store,
    get: async (workspace) => {
      if (storeDelayMs) await new Promise((done) => setTimeout(done, storeDelayMs));
      return await store.get(workspace);
    },
  };
  const engine = createAutoCommitEngine({ store: slowStore, model: scriptedGenerator("feat(a): x") });
  return {
    repo,
    engine,
    store,
    write: (path: string, text: string) => writeFile(join(repo, path), text),
    cleanup: async () => {
      restore();
      await temp.cleanup();
    },
  };
}

// The independent review's repro (review-c/steer.test.mts): steering input mid-turn must not reset
// the running turn's start record.
test("steering input submitted mid-turn keeps the running turn's record: all its changes are committed", async () => {
  const f = await submissionFixture("orvlet-auto-commit-steer-");
  try {
    const target = { workspacePath: f.repo, sessionId: "t" };
    await f.engine.turnInputSubmitted(target); // turn 1 submitted
    f.engine.turnStarted(target);
    await f.write("src/a.ts", "2\n"); // turn 1 edit before steering
    // The user sends guide/queue text while the turn runs: nothing is recorded.
    assert.equal(await f.engine.turnInputSubmitted(target), undefined);
    assert.equal(await f.engine.turnInputSubmitted(target, { requestedDelivery: "guide" }), undefined);
    assert.equal(await f.engine.turnInputSubmitted(target, { questionAnswer: true }), undefined);
    await f.write("src/b.ts", "b\n"); // turn 1 continues
    const out = await f.engine.turnEnded(target, true);
    assert.equal(out?.status, "committed", out?.message);
    assert.deepEqual(out?.files?.sort(), ["src/a.ts", "src/b.ts"]);
  } finally {
    await f.cleanup();
  }
});

test("steering right after submission, before the turn is observed, also keeps the record", async () => {
  const f = await submissionFixture("orvlet-auto-commit-steer-early-");
  try {
    const target = { workspacePath: f.repo, sessionId: "t" };
    const first = await f.engine.turnInputSubmitted(target);
    first?.settle({ accepted: true, delivery: "startNow" });
    await f.write("src/a.ts", "2\n");
    assert.equal(await f.engine.turnInputSubmitted(target), undefined, "the submitted turn is still running");
    f.engine.turnStarted(target);
    await f.write("src/b.ts", "b\n");
    assert.deepEqual((await f.engine.turnEnded(target, true))?.files?.sort(), ["src/a.ts", "src/b.ts"]);
  } finally {
    await f.cleanup();
  }
});

// The independent review's race repros (review-c/races.test.mts), cases B and C, and the
// startNow boundary rule (specs/auto-commit.md, "The turn boundary is one tree").
test("startNow while a turn runs: the boundary is the observed turn end, so every edit lands in exactly one turn (review B)", async () => {
  const f = await submissionFixture("orvlet-auto-commit-startnow-");
  try {
    const target = { workspacePath: f.repo, sessionId: "t" };
    f.engine.turnStarted(target);
    await f.engine.turnStartRecorded(target);
    await f.write("src/a.ts", "2\n");
    const next = await f.engine.turnInputSubmitted(target, { requestedDelivery: "startNow" });
    assert.ok(next, "startNow is remembered for the following turn");
    next.settle({ accepted: true, delivery: "startNow" });
    await f.write("src/late.ts", "late\n"); // turn 1 is still finishing after the ack
    const first = await f.engine.turnEnded(target, true);
    assert.equal(first?.status, "committed", first?.message);
    assert.deepEqual(first?.files?.sort(), ["src/a.ts", "src/late.ts"]);
    f.engine.turnStarted(target);
    await f.write("src/c.ts", "c\n");
    const second = await f.engine.turnEnded(target, true);
    assert.equal(second?.status, "committed", second?.message);
    assert.deepEqual(second?.files, ["src/c.ts"], "the next turn starts at the boundary, not at the ack");
  } finally {
    await f.cleanup();
  }
});

test("the next turn's edits made before its start is observed still count when it follows a startNow", async () => {
  const f = await submissionFixture("orvlet-auto-commit-startnow-fast-");
  try {
    const target = { workspacePath: f.repo, sessionId: "t" };
    f.engine.turnStarted(target);
    await f.engine.turnStartRecorded(target);
    await f.write("src/a.ts", "2\n");
    (await f.engine.turnInputSubmitted(target, { requestedDelivery: "startNow" }))?.settle({ accepted: true, delivery: "startNow" });
    const stopped = f.engine.turnEnded(target, false);
    await f.engine.turnStartRecorded(target); // the boundary tree is taken at the end event
    await f.write("src/c.ts", "c\n"); // the next turn edits before the Host observes its start
    assert.deepEqual((await stopped)?.files, ["src/a.ts"]);
    f.engine.turnStarted(target);
    assert.deepEqual((await f.engine.turnEnded(target, true))?.files, ["src/c.ts"]);
  } finally {
    await f.cleanup();
  }
});

test("a guide ack after the turn was seen to start keeps that turn's record (review C)", async () => {
  const f = await submissionFixture("orvlet-auto-commit-guide-ack-");
  try {
    const target = { workspacePath: f.repo, sessionId: "t" };
    const handle = await f.engine.turnInputSubmitted(target, {}); // the engine believes the session idle
    f.engine.turnStarted(target); // an automation turn is observed now
    handle?.settle({ accepted: true, delivery: "guide" }); // the agent admitted the input as guide
    await f.write("src/a.ts", "3\n");
    const out = await f.engine.turnEnded(target, true);
    assert.equal(out?.status, "committed", JSON.stringify(out));
    assert.deepEqual(out?.files, ["src/a.ts"]);
  } finally {
    await f.cleanup();
  }
});

test("sent before the record finished, even if it finished before the ack: lateStart (review A)", async () => {
  const f = await submissionFixture("orvlet-auto-commit-late-ack-", 300);
  try {
    const target = { workspacePath: f.repo, sessionId: "t" };
    const handle = f.engine.submitTurnInput(target);
    assert.ok(handle);
    // The agent service's 5 s bound passed: it sent the input; the agent edits meanwhile.
    await f.write("src/a.ts", "2\n");
    await handle.recorded; // the record finishes before the agent's answer arrives
    handle.settle({ accepted: true, delivery: "startNow", sentBeforeRecorded: true });
    f.engine.turnStarted(target);
    await f.write("src/b.ts", "b\n");
    const out = await f.engine.turnEnded(target, true);
    assert.equal(out?.lateStart, true);
  } finally {
    await f.cleanup();
  }
});

test("a rejected or queued submission leaves no record; the turn records when it is observed", async () => {
  const f = await submissionFixture("orvlet-auto-commit-rejected-");
  try {
    const target = { workspacePath: f.repo, sessionId: "t" };
    for (const outcome of [{ accepted: false }, { accepted: true, delivery: "queue" as const }]) {
      (await f.engine.turnInputSubmitted(target))?.settle(outcome);
      // The user edits after the failed submission, before any turn starts: never the turn's change.
      await f.write("notes.md", `user ${outcome.accepted}\n`);
      f.engine.turnStarted(target);
      await f.engine.turnStartRecorded(target);
      await f.write("src/a.ts", `${String(outcome.accepted)}\n`);
      const out = await f.engine.turnEnded(target, true);
      assert.deepEqual(out?.files, ["src/a.ts"], JSON.stringify(outcome));
    }
  } finally {
    await f.cleanup();
  }
});

test("a new session's first input: the record is bound to the created session id", async () => {
  const f = await submissionFixture("orvlet-auto-commit-new-session-");
  try {
    const handle = await f.engine.turnInputSubmitted({ workspacePath: f.repo });
    assert.ok(handle);
    // The agent writes before the command answer arrives and before the turn is observed.
    await f.write("src/new.ts", "n\n");
    handle.settle({ accepted: true, sessionId: "created", delivery: "startNow" });
    f.engine.turnStarted({ workspacePath: f.repo, sessionId: "created" });
    const out = await f.engine.turnEnded({ workspacePath: f.repo, sessionId: "created" }, true);
    assert.deepEqual(out?.files, ["src/new.ts"]);
    // A bind that arrives after the session's turn already ended is ignored.
    const late = await f.engine.turnInputSubmitted({ workspacePath: f.repo });
    f.engine.turnStarted({ workspacePath: f.repo, sessionId: "fast" });
    await f.engine.turnEnded({ workspacePath: f.repo, sessionId: "fast" }, true);
    late?.settle({ accepted: true, sessionId: "fast", delivery: "startNow" });
    await f.write("notes.md", "user later\n");
    f.engine.turnStarted({ workspacePath: f.repo, sessionId: "fast" });
    await f.engine.turnStartRecorded({ workspacePath: f.repo, sessionId: "fast" });
    await f.write("src/fast.ts", "f\n");
    assert.deepEqual((await f.engine.turnEnded({ workspacePath: f.repo, sessionId: "fast" }, true))?.files, ["src/fast.ts"]);
  } finally {
    await f.cleanup();
  }
});

test("an input sent before the start record finished marks the outcome lateStart", async () => {
  const f = await submissionFixture("orvlet-auto-commit-late-", 300);
  try {
    // As the agent service does when its 5 s bound passes: the input is sent and the handle settled
    // while the recording still runs.
    const late = { workspacePath: f.repo, sessionId: "late" };
    const handle = f.engine.submitTurnInput(late);
    assert.ok(handle);
    handle.settle({ accepted: true, delivery: "startNow" });
    await handle.recorded;
    f.engine.turnStarted(late);
    await f.write("src/a.ts", "2\n");
    const out = await f.engine.turnEnded(late, true);
    assert.equal(out?.status, "committed", out?.message);
    assert.equal(out?.lateStart, true);
    assert.equal((await f.store.get({ workspacePath: f.repo })).recent[0]?.lateStart, true, "Settings → Git shows it");

    // Recorded before the send: not late.
    const onTime = { workspacePath: f.repo, sessionId: "on-time" };
    const ready = f.engine.submitTurnInput(onTime);
    await ready?.recorded;
    ready?.settle({ accepted: true, delivery: "startNow" });
    f.engine.turnStarted(onTime);
    await f.write("src/a.ts", "3\n");
    assert.equal((await f.engine.turnEnded(onTime, true))?.lateStart, undefined);
  } finally {
    await f.cleanup();
  }
});
