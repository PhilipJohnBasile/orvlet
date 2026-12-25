// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/verifiedFixMemory.row1544.test.ts
// Verified repair memory (specs/verified-repair-memory.md, row 1544) through the real
// TaskLoopManager with controlled task/check ports, a receipt journal standing in for the
// runtime's CommandInbox-backed repair history, a real file store in a temporary folder and a
// fake Git diff. Covers admission, recall in the next follow-up, restart, stale revision, replaced
// encoder, changed project, same-path identity separation, low similarity, newer-schema files,
// refused receipts, deletion and the setting being off.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { OrvletStreamEvent, RepairReceipt, TaskLoopSnapshot } from "@orvlet/shared";
import { TaskLoopManager } from "../src/taskLoops/taskLoopManager.js";
import {
  createVerifiedFixFileStore,
  VERIFIED_FIX_TOKEN_ENCODER,
  VerifiedFixMemory,
} from "../src/taskLoops/verifiedFixMemory.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";
import type { SuccessCheckResult } from "../src/recipes/successCheckRunner.js";

const tick = async () => { for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
/** Waits for real file I/O and the loop's own continuation, bounded. */
async function settle(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the loop");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const PATCH = "diff --git a/src/sum.ts b/src/sum.ts\n--- a/src/sum.ts\n+++ b/src/sum.ts\n@@ -1 +1 @@\n-export const sum = (a, b) => a - b;\n+export const sum = (a, b) => a + b;\n";
const fail: SuccessCheckResult = {
  exitCode: 1, timedOut: false,
  output: "FAIL test/sum.test.ts sum adds two numbers expected 5 received -1",
  stdout: "FAIL test/sum.test.ts sum adds two numbers expected 5 received -1", stderr: "",
  tool: { shellPath: "/bin/sh", launchPath: "/usr/bin/sandbox-exec" },
} as SuccessCheckResult;
const pass: SuccessCheckResult = { exitCode: 0, timedOut: false, output: "ok 1 sum", stdout: "ok 1 sum", stderr: "",
  tool: { shellPath: "/bin/sh", launchPath: "/usr/bin/sandbox-exec" } } as SuccessCheckResult;

interface Options {
  dir: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  enabled?: boolean;
  revision?: string;
  encoder?: typeof VERIFIED_FIX_TOKEN_ENCODER;
  /** Drops checked receipts from the journal, as a CommandInbox refusal (stale epoch) would. */
  refuseCheckedInJournal?: boolean;
  dirtyAtStart?: boolean;
}

function fixture(options: Options) {
  const workspacePath = options.workspacePath ?? "/tmp/row1544-project";
  const events = new Emitter<OrvletStreamEvent>(), outcomes = new Emitter<OrvletTaskTerminalOutcome>(), pending = new Emitter<boolean>();
  const sends: { content: string; traceId: string }[] = [];
  const journal: RepairReceipt[] = [];
  const snapshots: TaskLoopSnapshot[] = [];
  const results: SuccessCheckResult[] = [];
  const logs: { message: string; details?: Record<string, unknown> }[] = [];
  let changed = false;
  const memory = new VerifiedFixMemory({
    store: createVerifiedFixFileStore(() => options.dir),
    enabled: async () => options.enabled !== false,
    readHistory: async () => ({ receipts: structuredClone(journal), hasMore: false }),
    git: { async getDiff({ path }) { return { path, availability: "available", patch: changed ? PATCH : null, beforeContent: null, afterContent: null } as never; } },
    ...(options.encoder ? { encoder: options.encoder } : {}),
    logger: { warn: (message, details) => logs.push({ message, details }), info: (message, details) => logs.push({ message, details }) },
  });
  const observe = () => ({
    observedAt: Date.now(), revision: options.revision ?? "c0ffee1", dirty: changed || options.dirtyAtStart === true,
    changes: changed ? [{ path: "src/sum.ts", status: "modified", source: "unstaged" as const }] : [],
    changesTruncated: false, unavailable: [], sourceDigest: null,
  });
  const manager = new TaskLoopManager({
    tasks: {
      async sendPrompt(input) { sends.push(input); },
      onTerminalOutcome: () => outcomes.event, onTaskEvent: () => events.event, onPendingInteraction: () => pending.event,
      async readLastAssistantText() { return ""; }, async readUsage() { return { tokens: 0, costUsd: null }; }, async readMode() { return "build"; },
    },
    checks: {
      async testRule() { return { behavior: "none" }; },
      async resolveSandbox() { return { ok: true, sandbox: { enforcement: "seatbelt", mode: "workspace-write", network: "off", label: "Workspace write · network off" } } as never; },
      async run() { return results.shift() ?? pass; },
    },
    receipts: {
      async readBoundary() { return { owner: { logEpoch: "epoch", branchGeneration: 0 }, busy: false }; },
      async observeSource() { return observe(); },
      async append(_ref, receipt, assertCurrent) {
        assertCurrent();
        if (options.refuseCheckedInJournal && receipt.kind === "checked") return;
        journal.push(structuredClone(receipt));
      },
    },
    verifiedFixes: memory,
  });
  manager.onDidChangeLoop((snapshot) => snapshots.push(snapshot));
  const ref = { workspacePath, ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}) };
  const start = () => manager.start({
    taskId: "task-1", ...ref, workspaceKey: options.workspaceIdentity || workspacePath, approvedCheckCommand: "pnpm test",
    command: { kind: "ralph", repair: true, prompt: "Fix the failing test", maxIterations: 2, check: { command: "pnpm test", timeoutMs: 10_000 } },
  });
  const agentTurnThatFixes = async () => {
    changed = true;
    const traceId = sends.at(-1)!.traceId;
    events.fire({ type: "task_run_started", taskId: "task-1", traceId: traceId as never, inputId: traceId as never, startedAt: 1 });
    outcomes.fire({ taskId: "task-1", inputId: traceId, outcome: "succeeded" });
    await tick();
  };
  const reset = () => { changed = false; };
  return { manager, memory, sends, journal, results, logs, ref, start, agentTurnThatFixes, reset, last: () => snapshots.at(-1)! };
}

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row1544-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

/** One complete repair: initial failure, agent fix, exact check passes. */
async function provenRepair(f: ReturnType<typeof fixture>) {
  f.results.push(fail, pass);
  await f.start(); await settle(() => f.sends.length === 1);
  await f.agentTurnThatFixes();
  await settle(() => f.last().status !== "checking" && f.last().status !== "running");
  assert.equal(f.last().status, "passed");
}

test("a verified repair is admitted from stored receipts and recalled after a restart as a reference", async () => {
  await withDir(async (dir) => {
    const first = fixture({ dir });
    await provenRepair(first);
    const listed = await first.memory.list(first.ref);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.revisionBefore, "c0ffee1");
    assert.equal(listed[0]!.failure.command, "pnpm test");
    assert.deepEqual(listed[0]!.verifiedCommands, ["pnpm test"]);
    // The stored entry carries the exact diff, its digest and the encoder identity.
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    const stored = JSON.parse(await readFile(join(dir, files[0]!), "utf8")) as { entries: { diff: { text: string }; encoder: unknown; workspaceKey: string }[] };
    assert.equal(stored.entries[0]!.diff.text, PATCH);
    assert.deepEqual(stored.entries[0]!.encoder, VERIFIED_FIX_TOKEN_ENCODER);
    assert.equal(stored.entries[0]!.workspaceKey, "/tmp/row1544-project");

    // A new Host process (new store and manager instance) recalls it for the same failure.
    const next = fixture({ dir });
    next.results.push(fail);
    await next.start(); await settle(() => next.sends.length === 1);
    const followUp = next.sends[0]!.content;
    assert.match(followUp, /Remembered verified repairs \(references only/u);
    assert.match(followUp, /observed at revision c0ffee1, failing stage check, command pnpm test/u);
    assert.ok(followUp.includes(PATCH.trim()));
    assert.match(followUp, /re-verify before relying on them\. Apply changes only through your normal edits; the exact check runs again\./u);
  });
});

test("recall is refused for another revision, a replaced encoder, another project, another identity and a different failure", async () => {
  await withDir(async (dir) => {
    await provenRepair(fixture({ dir }));
    const cases: { name: string; options: Partial<Options>; result?: SuccessCheckResult }[] = [
      { name: "changed revision", options: { revision: "d00d002" } },
      { name: "replaced encoder", options: { encoder: { ...VERIFIED_FIX_TOKEN_ENCODER, version: "2" } } },
      { name: "changed project", options: { workspacePath: "/tmp/another-project" } },
      { name: "same path, remote identity", options: { workspaceIdentity: "ssh://build-box/tmp/row1544-project" } },
      { name: "low similarity", options: {}, result: { ...fail, output: "TypeError cannot read properties of undefined reading length", stdout: "TypeError cannot read properties of undefined reading length" } as SuccessCheckResult },
    ];
    for (const entry of cases) {
      const f = fixture({ dir, ...entry.options });
      f.results.push(entry.result ?? fail);
      await f.start(); await settle(() => f.sends.length === 1);
      assert.ok(f.sends[0], entry.name);
      assert.doesNotMatch(f.sends[0]!.content, /Remembered verified repairs/u, entry.name);
    }
  });
});

test("receipts the CommandInbox did not store, a dirty start and a disabled setting are never admitted", async () => {
  for (const options of [{ refuseCheckedInJournal: true }, { dirtyAtStart: true }, { enabled: false }] as Partial<Options>[]) {
    await withDir(async (dir) => {
      const f = fixture({ dir, ...options });
      await provenRepair(f);
      assert.deepEqual(await readdir(dir), [], JSON.stringify(options));
    });
  }
});

test("still-failing and timed-out checks are never admitted", async () => {
  await withDir(async (dir) => {
    const f = fixture({ dir });
    f.results.push(fail, { ...fail, timedOut: true, exitCode: null } as SuccessCheckResult, fail);
    await f.start(); await settle(() => f.sends.length === 1);
    await f.agentTurnThatFixes();
    await settle(() => f.sends.length === 2);
    await f.agentTurnThatFixes();
    await settle(() => !["checking", "running", "waiting"].includes(f.last().status));
    assert.equal(f.last().status, "check-failed");
    assert.deepEqual(await readdir(dir), []);
  });
});

test("a newer-schema file is neither read nor overwritten; deletion removes entries", async () => {
  await withDir(async (dir) => {
    const f = fixture({ dir });
    await provenRepair(f);
    const [name] = await readdir(dir);
    const newer = JSON.stringify({ schemaVersion: 99, entries: [] });
    await writeFile(join(dir, name!), newer);
    assert.deepEqual(await f.memory.list(f.ref), []);
    const again = fixture({ dir });
    await provenRepair(again);
    assert.equal(await readFile(join(dir, name!), "utf8"), newer, "a newer Orvlet's file is left untouched");
    assert.ok(again.logs.some((log) => /written by a newer Orvlet/u.test(String(log.details?.error))), JSON.stringify(again.logs));

    await rm(join(dir, name!));
    const fresh = fixture({ dir });
    await provenRepair(fresh);
    const [entry] = await fresh.memory.list(fresh.ref);
    assert.ok(entry);
    assert.equal(await fresh.memory.delete(fresh.ref, entry!.entryId), true);
    assert.deepEqual(await fresh.memory.list(fresh.ref), []);
    await provenRepair(fixture({ dir }));
    assert.equal(await fresh.memory.forget(), 1);
    assert.deepEqual(await readdir(dir), []);
  });
});
