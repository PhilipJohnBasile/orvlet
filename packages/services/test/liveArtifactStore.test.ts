// Run with: pnpm exec tsx --test packages/services/test/liveArtifactStore.test.ts
// Live artifact data on the owning host (specs/live-artifacts.md): state limits, persistence across
// store instances (a restart), decisions, per-artifact tool rules, budget accounting and recovery.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";

async function withArtifact(
  run: (context: { storeDir: string; taskId: string; artifactId: string; open: () => ReturnType<typeof createArtifactStore> }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-live-store-"));
  const work = join(root, "workspace");
  await mkdir(work, { recursive: true });
  const page = join(work, "counter.html");
  await writeFile(page, '<meta name="orvlet-capabilities" content="state model tools"><p>0</p>');
  const storeDir = join(root, "store");
  const open = () => createArtifactStore({ rootDir: storeDir });
  try {
    const captured = await open().captureVersion({ taskId: "task-1", path: page });
    await run({ storeDir, taskId: "task-1", artifactId: captured.artifact.artifactId, open });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("nothing is decided or stored by default", async () => {
  await withArtifact(async ({ taskId, artifactId, open }) => {
    const record = await open().readLiveArtifact({ taskId, artifactId });
    assert.deepEqual(record.decisions, {});
    assert.deepEqual(record.alwaysAllowTools, []);
    assert.deepEqual(record.modelBudget, { limitTokens: 20_000, usedTokens: 0 });
    assert.equal(record.stateKeyCount, 0);
    await assert.rejects(open().readLiveArtifact({ taskId, artifactId: "ffffffffffffffffffffffff" }), /Unknown artifact/);
    await assert.rejects(open().readLiveArtifact({ taskId, artifactId: "../x" }), /Unknown artifact/);
  });
});

test("state persists across store instances and a refused write changes nothing", async () => {
  await withArtifact(async ({ taskId, artifactId, open }) => {
    const store = open();
    const set = await store.liveArtifactState({ taskId, artifactId, operation: { kind: "set", key: "count", value: 3 } });
    assert.equal(set.ok, true);
    await store.liveArtifactState({ taskId, artifactId, operation: { kind: "set", key: "items", value: ["a", { b: 1 }] } });
    // A new store instance reads what the first one wrote (the app restarted).
    const restarted = open();
    const got = await restarted.liveArtifactState({ taskId, artifactId, operation: { kind: "get", key: "count" } });
    assert.deepEqual(got.ok && got.value, 3);
    const keys = await restarted.liveArtifactState({ taskId, artifactId, operation: { kind: "keys" } });
    assert.deepEqual(keys.ok && keys.keys, ["count", "items"]);
    const missing = await restarted.liveArtifactState({ taskId, artifactId, operation: { kind: "get", key: "none" } });
    assert.equal(missing.ok && missing.value, null);

    const tooBig = await restarted.liveArtifactState({
      taskId,
      artifactId,
      operation: { kind: "set", key: "big", value: "x".repeat(33 * 1024) },
    });
    assert.equal(tooBig.ok, false);
    assert.match(!tooBig.ok ? tooBig.reason : "", /32 KiB/);
    for (const key of ["__proto__", "constructor", "bad key", "", "k".repeat(129)]) {
      const refused = await restarted.liveArtifactState({ taskId, artifactId, operation: { kind: "set", key, value: 1 } });
      assert.equal(refused.ok, false, key);
    }
    const notJson = await restarted.liveArtifactState({ taskId, artifactId, operation: { kind: "set", key: "u", value: undefined } });
    assert.equal(notJson.ok, false);

    // Total limit: 128 KiB. Four values of 31 KiB fit, the fifth does not and changes nothing.
    for (let index = 0; index < 4; index += 1) {
      const ok = await restarted.liveArtifactState({
        taskId,
        artifactId,
        operation: { kind: "set", key: `chunk${index}`, value: "y".repeat(31 * 1024) },
      });
      assert.equal(ok.ok, true, `chunk${index}`);
    }
    const over = await restarted.liveArtifactState({
      taskId,
      artifactId,
      operation: { kind: "set", key: "chunk4", value: "y".repeat(31 * 1024) },
    });
    assert.equal(over.ok, false);
    assert.match(!over.ok ? over.reason : "", /128 KiB/);
    const after = await open().liveArtifactState({ taskId, artifactId, operation: { kind: "keys" } });
    assert.ok(after.ok && !after.keys?.includes("chunk4"));

    const deleted = await open().liveArtifactState({ taskId, artifactId, operation: { kind: "delete", key: "count" } });
    assert.equal(deleted.ok && deleted.changed, true);
  });
});

test("key count is capped at 256", async () => {
  await withArtifact(async ({ taskId, artifactId, open }) => {
    const store = open();
    for (let index = 0; index < 256; index += 1) {
      const result = await store.liveArtifactState({ taskId, artifactId, operation: { kind: "set", key: `k${index}`, value: 1 } });
      assert.equal(result.ok, true);
    }
    const refused = await store.liveArtifactState({ taskId, artifactId, operation: { kind: "set", key: "k256", value: 1 } });
    assert.equal(refused.ok, false);
    assert.match(!refused.ok ? refused.reason : "", /256 keys/);
  });
});

test("decisions and per-artifact tool rules persist; a decision can return to not decided", async () => {
  await withArtifact(async ({ taskId, artifactId, open }) => {
    await open().setLiveArtifactDecision({ taskId, artifactId, capability: "state", decision: "allowed" });
    await open().setLiveArtifactDecision({ taskId, artifactId, capability: "tools", decision: "denied" });
    await open().setLiveArtifactToolRule({ taskId, artifactId, toolName: "Read", alwaysAllow: true });
    let record = await open().readLiveArtifact({ taskId, artifactId });
    assert.deepEqual(record.decisions, { state: "allowed", tools: "denied" });
    assert.deepEqual(record.alwaysAllowTools, ["Read"]);
    record = await open().setLiveArtifactDecision({ taskId, artifactId, capability: "tools", decision: null });
    assert.deepEqual(record.decisions, { state: "allowed" });
    record = await open().setLiveArtifactToolRule({ taskId, artifactId, toolName: "Read", alwaysAllow: false });
    assert.deepEqual(record.alwaysAllowTools, []);
    await assert.rejects(
      open().setLiveArtifactDecision({ taskId, artifactId, capability: "network" as never, decision: "allowed" }),
      /Unknown live artifact capability/,
    );
    await assert.rejects(open().setLiveArtifactToolRule({ taskId, artifactId, toolName: "a b", alwaysAllow: true }), /Invalid tool name/);
  });
});

test("allowing tools records the tools named in the prompt; another answer forgets them", async () => {
  await withArtifact(async ({ taskId, artifactId, open }) => {
    let record = await open().setLiveArtifactDecision({
      taskId,
      artifactId,
      capability: "tools",
      decision: "allowed",
      tools: ["Read", "Glob", "Read"],
    });
    assert.deepEqual(record.toolsConsented, ["Read", "Glob"]);
    record = await open().readLiveArtifact({ taskId, artifactId });
    assert.deepEqual(record.toolsConsented, ["Read", "Glob"], "kept across store instances");
    record = await open().setLiveArtifactDecision({ taskId, artifactId, capability: "tools", decision: "denied" });
    assert.equal(record.toolsConsented, undefined);
    await assert.rejects(
      open().setLiveArtifactDecision({ taskId, artifactId, capability: "tools", decision: "allowed", tools: ["a b"] }),
      /Invalid tool names/,
    );
  });
});

test("the model budget reserves estimates, settles real usage, refuses over the cap and resets", async () => {
  await withArtifact(async ({ taskId, artifactId, open }) => {
    const first = await open().reserveLiveArtifactModelTokens({ taskId, artifactId, tokens: 1_000 });
    assert.equal(first.ok, true);
    assert.equal(first.record.modelBudget.usedTokens, 1_000);
    const settled = await open().settleLiveArtifactModelTokens({ taskId, artifactId, reservedTokens: 1_000, usedTokens: 120 });
    assert.equal(settled.modelBudget.usedTokens, 120);
    const refused = await open().reserveLiveArtifactModelTokens({ taskId, artifactId, tokens: 19_881 });
    assert.equal(refused.ok, false);
    assert.equal(refused.record.modelBudget.usedTokens, 120, "a refused reservation charges nothing");
    const exact = await open().reserveLiveArtifactModelTokens({ taskId, artifactId, tokens: 19_880 });
    assert.equal(exact.ok, true);
    assert.equal((await open().readLiveArtifact({ taskId, artifactId })).modelBudget.usedTokens, 20_000);
    const nan = await open().reserveLiveArtifactModelTokens({ taskId, artifactId, tokens: Number.NaN });
    assert.equal(nan.ok, false);
    const reset = await open().resetLiveArtifactModelUsage({ taskId, artifactId });
    assert.equal(reset.modelBudget.usedTokens, 0);
  });
});

test("an unreadable live file is set aside and treated as empty", async () => {
  await withArtifact(async ({ storeDir, taskId, artifactId, open }) => {
    await open().setLiveArtifactDecision({ taskId, artifactId, capability: "state", decision: "allowed" });
    const liveDir = join(storeDir, taskId, "live");
    await writeFile(join(liveDir, `${artifactId}.json`), '{"version":1,"decisions":{"state":"root"}}');
    const warnings: string[] = [];
    const record = await createArtifactStore({ rootDir: storeDir, onWarning: (message) => warnings.push(message) }).readLiveArtifact({
      taskId,
      artifactId,
    });
    assert.deepEqual(record.decisions, {});
    assert.equal(warnings.length, 1);
    const names = await readdir(liveDir);
    assert.ok(names.some((name) => name.startsWith(`${artifactId}.json.corrupt-`)));
  });
});

test("the downloads decision persists across store instances and can be returned to undecided (row 1861)", async () => {
  await withArtifact(async ({ taskId, artifactId, open }) => {
    const store = open();
    const allowed = await store.setLiveArtifactDecision({ taskId, artifactId, capability: "downloads", decision: "allowed" });
    assert.equal(allowed.decisions.downloads, "allowed");
    assert.equal((await open().readLiveArtifact({ taskId, artifactId })).decisions.downloads, "allowed", "survives a restart");
    const denied = await open().setLiveArtifactDecision({ taskId, artifactId, capability: "downloads", decision: "denied" });
    assert.equal(denied.decisions.downloads, "denied");
    const cleared = await open().setLiveArtifactDecision({ taskId, artifactId, capability: "downloads", decision: null });
    assert.equal(cleared.decisions.downloads, undefined);
    await assert.rejects(open().setLiveArtifactDecision({ taskId, artifactId, capability: "files" as never, decision: "allowed" }), /Unknown live artifact capability/);
  });
});
