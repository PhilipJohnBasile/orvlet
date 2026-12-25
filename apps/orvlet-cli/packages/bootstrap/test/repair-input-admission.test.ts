// specs/task-loops.md: the ordinary input facade rechecks the owner after asynchronous preparation.
import assert from "node:assert/strict";
import test from "node:test";
import { createInputFacade } from "../src/app/input-facade.ts";
import { V4CommandExecutor } from "../src/orvlet-protocol-v4/commands/executor.ts";
import type { CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }

test("retiring the CLI branch during prompt preparation refuses the first Core admission", async () => {
  const gate = deferred<void>(), entered = deferred<void>(); let current = true, admissions = 0;
  const facade = createInputFacade({ sessionId: "s", traceContext: {}, logger: { warn() {} },
    async prepareUserExecutionBoundary() {}, async customCommandPromptResolver() { entered.resolve(); await gate.promise; return undefined; },
    runtime: { async admitPrompt() { admissions++; return { kind: "rejected", reason: "busy" }; } } } as never);
  const pending = facade.sendInput({ text: "Synthetic observed failure" }, {
    assertBeforeAdmission() { if (!current) throw Error("retired repair owner"); }, requireIdle: true,
  });
  const refused = assert.rejects(pending, /retired repair owner/u);
  await entered.promise; current = false; gate.resolve(); await refused;
  assert.equal(admissions, 0);
});

test("ordinary unfenced task input retains its existing Core admission", async () => {
  let admissions = 0;
  const facade = createInputFacade({ sessionId: "s", traceContext: {}, logger: { warn() {} }, async prepareUserExecutionBoundary() {},
    runtime: { async admitPrompt(input: string) { assert.equal(input, "Ordinary input"); admissions++; return { kind: "rejected", reason: "busy" }; } } } as never);
  await facade.sendInput({ text: "Ordinary input" }); assert.equal(admissions, 1);
});

function executorFixture() {
  let branch = 0, busy = false, lease = false, sends = 0;
  const ready = deferred<void>(), entered = deferred<void>();
  const record = { persistence: "immediate", workspace: { workspacePath: "/tmp/repair" }, app: { sessionId: "s",
    runtime: { acquireForegroundPromotionLease(input: { mode: string }) {
      assert.equal(input.mode, "idle-only"); if (busy) return { kind: "busy" };
      lease = true; return { kind: "acquired" };
    }, releaseForegroundPromotionLease() { lease = false; } },
    async sendInput(_input: unknown, options: { assertBeforeAdmission?: () => void; requireIdle?: boolean }) {
      entered.resolve(); await ready.promise; options.assertBeforeAdmission?.();
      assert.equal(options.requireIdle, true); sends++; return { kind: "rejected", reason: "busy" };
    } } };
  const executor = new V4CommandExecutor({ getRecord: () => record, getInputRoutingMode: () => "startNow",
    assertRepairOwner() { if (branch !== 0) throw Error("repair branch changed"); } } as never);
  const envelope = { commandId: "repair-input", clientId: "host", sessionId: "s", issuedAt: 1, type: "sendText",
    payload: { text: "Synthetic failure", modelSelection: { providerId: "fixture", modelId: "model" }, mode: "build", planEnabled: false, repairOwner: { logEpoch: "epoch", branchGeneration: 0,
      runId: "00000000-0000-4000-8000-000000000001" } } } as CommandEnvelope;
  return { executor, envelope, ready, entered, retire: () => { branch++; }, setBusy: () => { busy = true; },
    sends: () => sends, leased: () => lease };
}

test("normal repair handler refuses a newly busy task without forced takeover or queueing", async () => {
  const f = executorFixture(); f.setBusy();
  await assert.rejects(f.executor.execute(f.envelope), /became busy/u); assert.equal(f.sends(), 0); assert.equal(f.leased(), false);
});

test("normal repair handler retains the idle lease through preparation and releases it after stale-owner refusal", async () => {
  const f = executorFixture(), pending = f.executor.execute(f.envelope);
  const refused = assert.rejects(pending, /branch changed/u);
  await f.entered.promise; assert.equal(f.leased(), true); f.retire(); f.ready.resolve(); await refused;
  assert.equal(f.sends(), 0); assert.equal(f.leased(), false);
});


test("an already-dispatched repair input may finish preparation after LocalHost Stop for the same CLI owner", async () => {
  const gate = deferred<void>(), entered = deferred<void>(); let localStopped = false, admissions = 0;
  const facade = createInputFacade({ sessionId: "s", traceContext: {}, logger: { warn() {} },
    async prepareUserExecutionBoundary() {}, async customCommandPromptResolver() { entered.resolve(); await gate.promise; return undefined; },
    runtime: { async admitPrompt() { admissions++; return { kind: "started", turnId: "synthetic-turn", completion: Promise.resolve({}) }; } } } as never);
  const pending = facade.sendInput({ text: "Already dispatched synthetic failure" }, {
    // The live record/epoch/branch remains current; LocalHost Stop is not remote revocation.
    assertBeforeAdmission() {}, requireIdle: true,
  });
  await entered.promise; localStopped = true; gate.resolve();
  const result = await pending;
  assert.equal(localStopped, true); assert.equal(result.kind, "started_turn"); assert.equal(admissions, 1);
});
