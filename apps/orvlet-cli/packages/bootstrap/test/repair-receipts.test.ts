// specs/task-loops.md: current owner/branch, completed writer ACK and inert restart queries.
import assert from "node:assert/strict";
import test from "node:test";
import { repairReceiptSchema, repairReceiptId, type RepairReceipt } from "@orvlet/shared";
import type { SessionEntryInfo } from "@orvlet/contracts";
import type { CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { ConversationV4Gateway } from "../src/orvlet-protocol-v4/v4-gateway.ts";
import { V4CommandExecutor } from "../src/orvlet-protocol-v4/commands/executor.ts";
import type { V4SessionRecordView } from "../src/orvlet-protocol-v4/commands/types.ts";
import type { OrvletProtocolAgentServerContext } from "../src/orvlet-protocol/server-types.ts";
import { persistRepairReceipt, readRepairReceipts, readRepairBoundary, assertRepairOwner } from "../src/orvlet-protocol/repair-receipt-persistence.ts";

const runId = "00000000-0000-4000-8000-000000000001";
const workspace = { workspacePath: "/tmp/repair-synthetic", workspaceIdentity: "remote:repair", workspaceKey: "remote:repair" };
const receipt = repairReceiptSchema.parse({ version: 1, id: repairReceiptId("s", runId, "started"), runId,
  sessionId: "s", workspace, owner: { logEpoch: "epoch", branchGeneration: 0 }, iteration: 0,
  observedAt: 1, kind: "started", prompt: "Synthetic failure", maxIterations: 2,
  check: { command: "node synthetic.mjs", timeoutMs: 10000, stages: [{ name: "check", command: "node synthetic.mjs" }] } });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
function fixture() {
  const state = { branch: 0, epoch: "epoch", busy: false, serving: true, persisted: 0,
    keyGate: undefined as Promise<void> | undefined, draftGate: undefined as Promise<void> | undefined,
    entered: deferred<void>(), entries: [] as SessionEntryInfo[], reads: 0 };
  const record = { app: { sessionId: "s", runtime: { getRepairBoundary: () => ({ branchGeneration: state.branch, busy: state.busy }),
    async ensureSessionPersistedForExternalActivity() { if (state.draftGate) await state.draftGate; state.persisted++; } } },
    workspace: { workspacePath: workspace.workspacePath, workspaceIdentity: workspace.workspaceIdentity }, persistence: "immediate" } as unknown as V4SessionRecordView;
  const sessions = new Map([["s", record]]);
  const context = { sessions, assertServing() { if (!state.serving) throw new Error("owner closed"); },
    v4Gateway: { getRepairLogEpoch: () => state.epoch },
    deps: { sessionStore: {
      async appendSessionEntryOnce(input: { entry: SessionEntryInfo }, preparation: { assertCurrent(): void }) {
        state.entered.resolve(); if (state.keyGate) await state.keyGate;
        preparation.assertCurrent(); state.entries.push(input.entry); return true;
      },
      async getSession() { state.reads++; return { directory: workspace.workspacePath, workspaceID: workspace.workspaceIdentity }; },
      async sessionEntries() { return state.entries; },
    } },
  } as unknown as OrvletProtocolAgentServerContext;
  return { state, record, sessions, context };
}
function envelope(value: RepairReceipt = receipt, epoch = "epoch"): CommandEnvelope {
  return { commandId: value.id, clientId: "host", sessionId: "s", type: "appendRepairReceipt",
    issuedAt: 1, baseLogEpoch: epoch, payload: { receipt: value } };
}

test("existing CommandInbox/native executor returns a completed writer result, never a pending admission", async () => {
  const f = fixture(), gate = deferred<void>(); f.state.keyGate = gate.promise;
  const executor = new V4CommandExecutor({ getRecord: (id) => f.sessions.get(id),
    appendRepairReceipt: (record, value) => persistRepairReceipt(f.context, record, value) } as never);
  const gateway = new ConversationV4Gateway({ sessionExists: (id) => f.sessions.has(id), emitWireFrame() {},
    executeCommand: (value, admission) => executor.execute(value, admission) }, { createLogEpoch: () => "epoch" });
  gateway.getRepairLogEpoch("s");
  let settled = false;
  const pending = gateway.handleCommand(envelope()).then((ack) => { settled = true; return ack; });
  await f.state.entered.promise; assert.equal(settled, false); assert.equal(f.state.entries.length, 0);
  gate.resolve(); const ack = await pending;
  assert.equal(ack.status, "accepted");
  assert.deepEqual(ack.result, { type: "repairReceiptAppended", receiptId: receipt.id, inserted: true });
  assert.equal(f.state.entries.length, 1);
  assert.equal((await gateway.handleCommand(envelope())).status, "duplicate");
  assert.equal(f.state.entries.length, 1);
});

test("invalid payload and stale epoch never reach the existing writer", async () => {
  let calls = 0;
  const gateway = new ConversationV4Gateway({ sessionExists: () => true, emitWireFrame() {}, async executeCommand() { calls++; return undefined; } },
    { createLogEpoch: () => "epoch" });
  gateway.getRepairLogEpoch("s");
  assert.equal((await gateway.handleCommand({ ...envelope(), payload: { receipt, fabricated: true } })).status, "rejected");
  assert.equal((await gateway.handleCommand(envelope(receipt, "old-epoch"))).status, "stale");
  assert.equal(calls, 0);
});

for (const change of ["record", "branch", "epoch", "close", "foreign-turn"] as const) {
  test(`current ${change} is rechecked after storage-key readiness and immediately before writing`, async () => {
    const f = fixture(), gate = deferred<void>(); f.state.keyGate = gate.promise;
    const pending = persistRepairReceipt(f.context, f.record, receipt);
    const refusal = assert.rejects(pending, /changed|closed|busy/u);
    await f.state.entered.promise;
    if (change === "record") f.sessions.set("s", { ...f.record });
    else if (change === "branch") f.state.branch++;
    else if (change === "epoch") f.state.epoch = "replacement";
    else if (change === "close") f.state.serving = false;
    else f.state.busy = true;
    gate.resolve(); await refusal; assert.equal(f.state.entries.length, 0);
  });
}

test("deferred session preparation cannot publish into a replacement record", async () => {
  const f = fixture(), gate = deferred<void>(); f.record.persistence = "deferred"; f.state.draftGate = gate.promise;
  const pending = persistRepairReceipt(f.context, f.record, receipt), refusal = assert.rejects(pending, /changed/u);
  f.sessions.set("s", { ...f.record }); gate.resolve(); await refusal;
  assert.equal(f.state.entries.length, 0); assert.equal(f.record.persistence, "deferred");
});

test("restart history reads persisted facts without resuming a task or restoring an active loop", async () => {
  const f = fixture(); await persistRepairReceipt(f.context, f.record, receipt); f.sessions.clear();
  let resumes = 0;
  const gateway = new ConversationV4Gateway({ sessionExists: () => false, emitWireFrame() {}, async executeCommand() { throw Error("not a query"); },
    async resumePersistedSession() { resumes++; throw Error("history must not resume"); },
    readRepairReceipts: (params) => readRepairReceipts(f.context, params) });
  const history = await gateway.repairReceipts({ sessionId: "s", workspace });
  assert.deepEqual(history.receipts, [receipt]); assert.equal(history.hasMore, false);
  assert.equal(resumes, 0); assert.equal(f.sessions.size, 0); assert.equal(f.state.entries.length, 1);
  await assert.rejects(gateway.repairReceipts({ sessionId: "s", workspace: { ...workspace, workspacePath: workspace.workspacePath + "-foreign" } }), /another task workspace/u);
});

test("live boundary reads preserve canonical remote identity and require the current task", () => {
  const f = fixture(); assert.deepEqual(readRepairBoundary(f.context, { sessionId: "s", workspace }), {
    owner: { logEpoch: "epoch", branchGeneration: 0 }, busy: false });
  assertRepairOwner(f.context, f.record, { logEpoch: "epoch", branchGeneration: 0 });
  assert.throws(() => readRepairBoundary(f.context, { sessionId: "s", workspace: { ...workspace, workspaceIdentity: "remote:other", workspaceKey: "remote:other" } }), /not active/u);
  f.sessions.clear(); assert.throws(() => readRepairBoundary(f.context, { sessionId: "s", workspace }), /not active/u);
});
