// Existing Ralph owner with controlled task/check/store ports; no app, model or process launch.
import assert from "node:assert/strict";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { type RepairReceipt, type OrvletStreamEvent, type TaskLoopSnapshot } from "@orvlet/shared";
import { TaskLoopManager } from "../src/taskLoops/taskLoopManager.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";
import type { SuccessCheckRequest, SuccessCheckResult } from "../src/recipes/successCheckRunner.js";
import type { TaskLoopRuleDecision } from "../src/taskLoops/taskLoopPorts.js";

const workspace = "/tmp/repair-owned";
const tick = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
function fixture() {
  const events = new Emitter<OrvletStreamEvent>(), outcomes = new Emitter<OrvletTaskTerminalOutcome>(), pending = new Emitter<boolean>();
  const sends: { taskId: string; traceId: string; content: string; clientMode: string }[] = [];
  const checks: SuccessCheckRequest[] = [], receipts: RepairReceipt[] = [], snapshots: TaskLoopSnapshot[] = [];
  const state = {
    mode: "build" as string | null, rule: { behavior: "none" } as TaskLoopRuleDecision,
    results: [] as (SuccessCheckResult | Promise<SuccessCheckResult>)[],
    appendGate: undefined as undefined | ((receipt: RepairReceipt) => Promise<void>),
    remoteAppendGate: undefined as undefined | ((receipt: RepairReceipt) => Promise<void>),
    sendGate: undefined as Promise<void> | undefined,
    sendEntered: undefined as (() => void) | undefined,
    failChecked: false, failFinished: false, branchGeneration: 0, busy: false, failSend: false,
  };
  const source = { observedAt: 1, revision: "observed-branch-hash", dirty: true,
    changes: [{ path: "fixture.ts", status: "modified", source: "unstaged" as const }], changesTruncated: false,
    unavailable: ["The complete source bytes are not inventoried."], sourceDigest: null };
  const manager = new TaskLoopManager({
    tasks: { async sendPrompt(input) {
      if (state.failSend) throw Error("busy owner admission refused");
      sends.push(input); state.sendEntered?.(); if (state.sendGate) await state.sendGate;
    }, onTerminalOutcome: () => outcomes.event,
      onTaskEvent: () => events.event, onPendingInteraction: () => pending.event,
      async readLastAssistantText() { return ""; }, async readUsage() { return { tokens: 0, costUsd: null }; },
      async readMode() { return state.mode; } },
    checks: { async testRule() { return state.rule; }, async resolveSandbox() { return { ok: true,
      sandbox: { enforcement: "seatbelt", mode: "workspace-write", network: "off", label: "Workspace write · network off" } }; },
      async run(input) { checks.push(input); return await (state.results.shift() ?? { exitCode: 0, timedOut: false, output: "", stdout: "", stderr: "" }); } },
    receipts: { async readBoundary() { return { owner: { logEpoch: "epoch", branchGeneration: state.branchGeneration }, busy: state.busy }; },
      async observeSource() { return source; }, async append(_ref, receipt, assertCurrent) {
      if (state.remoteAppendGate) {
        // This branch models a request already dispatched to the same live CLI owner. Local
        // Stop cannot revoke its immutable write; the manager still fences its continuation.
        assertCurrent(); await state.remoteAppendGate(receipt);
      } else {
        if (state.appendGate) await state.appendGate(receipt);
        assertCurrent();
      }
      if ((state.failChecked && receipt.kind === "checked") || (state.failFinished && receipt.kind === "finished")) throw Error("fixture storage refused");
      receipts.push(structuredClone(receipt));
    } },
  });
  manager.onDidChangeLoop((snapshot) => snapshots.push(snapshot));
  const start = async (maxIterations = 2, repair = true) => manager.start({ taskId: "task", workspacePath: workspace,
    workspaceKey: workspace, approvedCheckCommand: "pnpm test", command: { kind: "ralph", ...(repair ? { repair: true as const } : {}),
      prompt: "Fix this failure", maxIterations, check: { command: "pnpm test", timeoutMs: 10000 } } });
  const finishTurn = async (outcome: "succeeded" | "failed" = "succeeded") => {
    const traceId = sends.at(-1)!.traceId;
    events.fire({ type: "task_run_started", taskId: "task", traceId: traceId as never, inputId: traceId as never, startedAt: 1 });
    outcomes.fire({ taskId: "task", inputId: traceId, outcome, ...(outcome === "failed" ? { error: "fixture agent failure" } : {}) });
    await tick();
  };
  return { manager, state, sends, checks, receipts, events, start, finishTurn, last: () => snapshots.at(-1)! };
}
const fail = { exitCode: 7, timedOut: false, output: "out-token\nerr-token", stdout: "out-token", stderr: "err-token",
  tool: { shellPath: "/bin/sh", launchPath: "/usr/bin/sandbox-exec" } };

test("initial check pass needs zero configured agent turns and persists the observed check", async () => {
  const f = fixture(); await f.start(); await tick();
  assert.equal(f.checks.length, 1); assert.equal(f.sends.length, 0);
  assert.equal(f.last().status, "passed"); assert.equal(f.last().iteration, 0);
  assert.deepEqual(f.receipts.map((receipt) => receipt.kind), ["started", "checked", "finished"]);
  assert.equal(f.last().initialCheck?.exitCode, 0);
});

test("initial failure supplies unchanged command/stdout/stderr to ordinary task, then exact check passes", async () => {
  const f = fixture(); f.state.results.push(fail, { exitCode: 0, timedOut: false, output: "pass", stdout: "pass", stderr: "" });
  await f.start(); await tick();
  assert.equal(f.checks[0]!.command, "pnpm test"); assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0]!.taskId, "task"); assert.equal(f.sends[0]!.clientMode, "desktop-continuous");
  assert.match(f.sends[0]!.content, /Fix this failure/u); assert.match(f.sends[0]!.content, /Exit code: 7/u);
  assert.match(f.sends[0]!.content, /out-token/u); assert.match(f.sends[0]!.content, /err-token/u);
  await f.finishTurn();
  assert.equal(f.last().status, "passed"); assert.equal(f.sends.length, 1); assert.equal(f.checks.length, 2);
  const observed = f.receipts.find((receipt) => receipt.kind === "checked"); assert.ok(observed?.kind === "checked");
  assert.equal(observed.stages[0]!.tool?.shellPath, "/bin/sh"); assert.equal(observed.sourceBefore.sourceDigest, null);
});

test("Ask pauses before initial check; later deny still wins over Run check", async () => {
  const f = fixture(); f.state.rule = { behavior: "ask" }; await f.start(); await tick();
  assert.equal(f.last().status, "check-approval"); assert.equal(f.checks.length, 0); assert.equal(f.sends.length, 0);
  f.state.rule = { behavior: "deny" }; f.manager.approveCheck(f.last().loopId); await tick();
  assert.equal(f.last().status, "stopped"); assert.equal(f.checks.length, 0);
});

for (const [mode, rule] of [["plan", "none"], ["build", "deny"]] as const) {
  test(`${mode}/${rule} refuses before a check, receipt or agent turn`, async () => {
    const f = fixture(); f.state.mode = mode; f.state.rule = { behavior: rule };
    await assert.rejects(f.start()); assert.equal(f.checks.length, 0); assert.equal(f.receipts.length, 0); assert.equal(f.sends.length, 0);
  });
}

test("Stop cancels the actual check signal and rejects its late completion", async () => {
  const f = fixture(), gate = deferred<SuccessCheckResult>(); f.state.results.push(gate.promise);
  await f.start(); await tick(); assert.equal(f.checks.length, 1);
  const id = f.last().loopId; f.manager.stop(id); assert.equal(f.checks[0]!.signal?.aborted, true);
  gate.resolve(fail); await tick(); assert.equal(f.last().status, "stopped"); assert.equal(f.sends.length, 0);
  assert.equal(f.receipts.filter((receipt) => receipt.kind === "checked").length, 0);
});

test("completed-check persistence failure stops without advertising a pass or dispatching a repair", async () => {
  const f = fixture(); f.state.failChecked = true; await f.start(); await tick();
  assert.equal(f.last().status, "failed"); assert.equal(f.sends.length, 0); assert.match(f.last().stopReason!, /history could not be saved/u);
});

test("terminal persistence failure stays visible, with no hidden retry", async () => {
  const f = fixture(); f.state.failFinished = true; await f.start(); await tick();
  assert.match(f.last().receiptError!, /fixture storage refused/u);
  assert.equal(f.receipts.filter((receipt) => receipt.kind === "finished").length, 0); assert.equal(f.sends.length, 0);
});

test("initial check does not consume the bounded agent turn limit", async () => {
  const f = fixture(); f.state.results.push(fail, fail); await f.start(1); await tick(); await f.finishTurn();
  assert.equal(f.sends.length, 1); assert.equal(f.checks.length, 2); assert.equal(f.last().status, "check-failed");
  assert.equal(f.last().iteration, 1);
});

test("a replaced stopped owner cannot commit or publish its delayed receipt", async () => {
  const f = fixture(), gate = deferred<void>(); let oldRun = "";
  f.state.results.push(fail);
  f.state.appendGate = async (receipt) => { if (receipt.kind === "checked" && receipt.runId === oldRun) await gate.promise; };
  const old = await f.start(); oldRun = old.loopId; await tick(); f.manager.stop(old.loopId);
  const replacement = await f.start(); await tick(); gate.resolve(); await tick();
  assert.equal(f.last().loopId, replacement.loopId); assert.equal(f.last().status, "passed"); assert.equal(f.sends.length, 0);
  assert.equal(f.receipts.some((receipt) => receipt.kind === "checked" && receipt.runId === old.loopId), false);
});

test("ordinary Ralph still sends the first prompt before any check", async () => {
  const f = fixture(); await f.start(2, false);
  assert.equal(f.sends[0]!.content, "Fix this failure"); assert.equal(f.checks.length, 0); assert.equal(f.receipts.length, 0);
  await f.finishTurn(); assert.equal(f.checks.length, 1); assert.equal(f.last().status, "passed");
});


test("a task already busy is refused before initial command or durable start", async () => {
  const f = fixture(); f.state.busy = true;
  await assert.rejects(f.start(), /idle task/u); assert.equal(f.checks.length, 0); assert.equal(f.receipts.length, 0); assert.equal(f.sends.length, 0);
});

test("a foreign turn during initial command cancels repair and cannot receive the failure", async () => {
  const f = fixture(), gate = deferred<SuccessCheckResult>(); f.state.results.push(gate.promise);
  await f.start(); await tick(); f.state.busy = true;
  f.events.fire({ type: "task_run_started", taskId: "task", traceId: "foreign" as never, inputId: "foreign" as never, startedAt: 1 });
  assert.equal(f.checks[0]!.signal?.aborted, true); gate.resolve(fail); await tick();
  assert.equal(f.last().status, "stopped"); assert.equal(f.sends.length, 0);
});

test("a branch change during initial check refuses the stale receipt and first agent turn", async () => {
  const f = fixture(), gate = deferred<SuccessCheckResult>(); f.state.results.push(gate.promise);
  await f.start(); await tick(); f.state.branchGeneration = 1; gate.resolve(fail); await tick();
  assert.equal(f.sends.length, 0); assert.equal(f.last().status, "failed");
  assert.equal(f.receipts.filter((receipt) => receipt.kind === "checked").length, 0);
});


test("Stop remains reachable during initial history readiness and prevents the first command", async () => {
  const f = fixture(), gate = deferred<void>();
  f.state.appendGate = async (receipt) => { if (receipt.kind === "started") await gate.promise; };
  const started = await f.start(); f.manager.stop(started.loopId); gate.resolve(); await tick();
  assert.equal(f.last().status, "stopped"); assert.equal(f.checks.length, 0); assert.equal(f.sends.length, 0);
  assert.equal(f.receipts.some((receipt) => receipt.kind === "started"), false);
});

test("uncertain or refused repair input stops without retrying against a busy owner", async () => {
  const f = fixture(); f.state.results.push(fail); f.state.failSend = true;
  await f.start(); await tick();
  assert.equal(f.last().status, "stopped"); assert.match(f.last().stopReason!, /busy owner admission refused/u);
  assert.equal(f.checks.length, 1); assert.equal(f.sends.length, 0);
});

test("Ask Run check approves this initial execution without removing the next-run rule", async () => {
  const f = fixture(); f.state.rule = { behavior: "ask" }; f.state.results.push(fail);
  await f.start(); await tick(); f.manager.approveCheck(f.last().loopId); await tick();
  assert.equal(f.checks.length, 1); assert.equal(f.sends.length, 1);
  await f.finishTurn(); assert.equal(f.last().status, "check-approval"); assert.equal(f.checks.length, 1);
});


test("Stop during an already-dispatched start append allows that fact only and starts no check or turn", async () => {
  const f = fixture(), gate = deferred<void>(), entered = deferred<void>();
  f.state.remoteAppendGate = async (receipt) => { if (receipt.kind === "started") { entered.resolve(); await gate.promise; } };
  const run = await f.start(); await entered.promise; f.manager.stop(run.loopId); gate.resolve(); await tick();
  assert.equal(f.last().status, "stopped"); assert.equal(f.last().iteration, 0);
  assert.equal(f.receipts.filter((receipt) => receipt.kind === "started" && receipt.runId === run.loopId).length, 1);
  assert.equal(f.receipts.some((receipt) => receipt.kind === "checked"), false);
  assert.equal(f.checks.length, 0); assert.equal(f.sends.length, 0);
  await tick(); assert.equal(f.last().status, "stopped"); assert.equal(f.checks.length, 0);
});

test("Stop during an already-dispatched failed-check append allows its original observation but no repair prompt", async () => {
  const f = fixture(), gate = deferred<void>(), entered = deferred<void>(); f.state.results.push(fail);
  f.state.remoteAppendGate = async (receipt) => { if (receipt.kind === "checked") { entered.resolve(); await gate.promise; } };
  const run = await f.start(); await entered.promise; assert.equal(f.checks.length, 1);
  f.manager.stop(run.loopId); gate.resolve(); await tick();
  const observed = f.receipts.filter((receipt) => receipt.kind === "checked");
  assert.equal(observed.length, 1); assert.equal(observed[0]!.runId, run.loopId);
  assert.equal(f.last().status, "stopped"); assert.equal(f.sends.length, 0); assert.equal(f.checks.length, 1);
  await tick(); assert.equal(f.sends.length, 0); assert.equal(f.last().status, "stopped");
});

test("Stop during first prompt preparation permits only that sent request and ignores its late success or failure", async () => {
  const f = fixture(), gate = deferred<void>(), entered = deferred<void>();
  f.state.results.push(fail); f.state.sendGate = gate.promise; f.state.sendEntered = () => entered.resolve();
  const run = await f.start(); await entered.promise; assert.equal(f.sends.length, 1); assert.equal(f.checks.length, 1);
  f.manager.stop(run.loopId); gate.resolve(); await tick(); await f.finishTurn("succeeded"); await f.finishTurn("failed");
  assert.equal(f.last().status, "stopped"); assert.equal(f.last().iteration, 1);
  assert.equal(f.sends.length, 1); assert.equal(f.checks.length, 1);
  assert.equal(f.receipts.filter((receipt) => receipt.kind === "checked").length, 1);
});

test("an old same-owner observation cannot resurrect or dispatch work into a replacement loop", async () => {
  const f = fixture(), gate = deferred<void>(), entered = deferred<void>(); let oldRun = "";
  f.state.results.push(fail);
  f.state.remoteAppendGate = async (receipt) => {
    if (receipt.kind === "checked" && receipt.runId === oldRun) { entered.resolve(); await gate.promise; }
  };
  const old = await f.start(); oldRun = old.loopId; await entered.promise; f.manager.stop(old.loopId);
  const replacement = await f.start(); await tick(); gate.resolve(); await tick();
  assert.equal(f.last().loopId, replacement.loopId); assert.equal(f.last().status, "passed");
  assert.equal(f.receipts.filter((receipt) => receipt.kind === "checked" && receipt.runId === old.loopId).length, 1);
  assert.equal(f.sends.length, 0); assert.equal(f.manager.list().find((loop) => loop.loopId === old.loopId)!.status, "stopped");
});
