// specs/task-loops.md: only the LocalHost owner writes; receipt admission is not writer completion.
import assert from "node:assert/strict";
import test from "node:test";
import { repairReceiptSchema, repairReceiptId } from "@orvlet/shared";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import { createTaskLoopReceiptPort } from "../src/taskLoops/taskLoopReceipts.js";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { createOrvletAgentConnectionScope } from "../src/orvlet-agent/orvletAgentConnectionScope.js";

const runId = "00000000-0000-4000-8000-000000000001", directory = "/tmp/repair-synthetic";
const ref = { taskId: "s", workspacePath: directory, workspaceIdentity: " local:fixture " };
const receipt = repairReceiptSchema.parse({ version: 1, id: repairReceiptId("s", runId, "started"), runId,
  sessionId: "s", owner: { logEpoch: "epoch", branchGeneration: 0 },
  workspace: { workspacePath: directory, workspaceIdentity: "local:fixture", workspaceKey: "local:fixture" },
  observedAt: 1, iteration: 0, kind: "started", prompt: "Synthetic failure", maxIterations: 2,
  check: { command: "node synthetic.mjs", timeoutMs: 10000, stages: [{ name: "check", command: "node synthetic.mjs" }] } });

for (const status of ["accepted", "duplicate", "noop"] as const) {
  test(`${status} without a typed completed writer result cannot claim durable history`, async () => {
    const port = createTaskLoopReceiptPort({ agent: { async sendConversationCommandV4(params) {
      return { commandId: params.envelope.commandId, status, revisionAtDecision: 0 };
    }, async conversationRepairBoundaryV4() { return { owner: receipt.owner, busy: false }; },
    async conversationRepairReceiptsV4() { return { receipts: [], hasMore: false }; } } });
    await assert.rejects(port.append(ref, receipt, () => {}), /completed store write/u);
  });
}

test("typed writer completion retains exact command/epoch/canonical workspace and checks local owner after await", async () => {
  let current = true, calls = 0;
  const port = createTaskLoopReceiptPort({ agent: { async sendConversationCommandV4(params) {
    calls++; assert.equal(params.workspaceIdentity, "local:fixture"); assert.equal(params.envelope.baseLogEpoch, "epoch");
    assert.equal(params.envelope.type, "appendRepairReceipt"); assert.notEqual(params.envelope.commandId, receipt.id);
    return { commandId: params.envelope.commandId, status: "accepted", revisionAtDecision: 0,
      result: { type: "repairReceiptAppended", receiptId: receipt.id, inserted: true } } as CommandAck;
  }, async conversationRepairBoundaryV4() { return { owner: receipt.owner, busy: false }; },
  async conversationRepairReceiptsV4() { return { receipts: [], hasMore: false }; } } });
  await port.append(ref, receipt, () => { if (!current) throw Error("local repair stopped"); }); assert.equal(calls, 1);
  current = false; await assert.rejects(port.append(ref, receipt, () => { if (!current) throw Error("local repair stopped"); }), /stopped/u);
  assert.equal(calls, 1);
});

test("actual Git producers retain dirty/revision/change observations without inventing byte hashes", async () => {
  const queried: string[] = [];
  const port = createTaskLoopReceiptPort({ agent: {} as never, git: {
    async refresh() {
      queried.push("refresh");
      const change = { workspaceRelativePath: "synthetic.ts", kind: "modified" };
      return { summary: { isRepository: true, isDirty: true }, stagedChanges: [change], unstagedChanges: [change] } as never;
    },
    async getLocalBranches() { queried.push("branches"); return { branches: [{ isCurrent: true, commitHash: "actual-producer-revision" }] } as never; },
  } });
  const observation = await port.observeSource(ref);
  assert.equal(observation.revision, "actual-producer-revision"); assert.equal(observation.dirty, true);
  assert.deepEqual(observation.changes.map((change) => change.source), ["staged", "unstaged"]);
  assert.equal(observation.sourceDigest, null); assert.match(observation.unavailable.join(" "), /complete source tree/u);
  assert.deepEqual(queried.sort(), ["branches", "refresh"]);
});

test("unavailable or rejected Git producers remain explicit observations", async () => {
  const absent = createTaskLoopReceiptPort({ agent: {} as never });
  assert.equal((await absent.observeSource(ref)).revision, null);
  const failed = createTaskLoopReceiptPort({ agent: {} as never, git: {
    async refresh() { throw Error("unavailable"); }, async getLocalBranches() { throw Error("unavailable"); },
  } });
  const observation = await failed.observeSource(ref);
  assert.equal(observation.dirty, null); assert.equal(observation.revision, null); assert.equal(observation.changes.length, 0);
  assert.ok(observation.unavailable.length >= 5);
});

for (const type of ["appendRepairReceipt", "sendText"] as const) {
  test(`RPC facade cannot forge the LocalHost ${type} repair owner or start a runtime`, async () => {
    let starts = 0;
    const base = createOrvletAgentService({ commandResolver: async () => { starts++; throw Error("must not start"); } });
    const scope = createOrvletAgentConnectionScope(base, { connectionId: "fixture-relay", clientMode: "desktop-continuous", role: "trusted-host-relay" });
    try {
      const envelope = { commandId: "cmd", clientId: "renderer", sessionId: "s", issuedAt: 1, type,
        payload: type === "appendRepairReceipt" ? { receipt } : { text: "untrusted repair", repairOwner: { ...receipt.owner, runId } } };
      await assert.rejects(scope.service.sendConversationCommandV4({ workspacePath: directory, envelope: envelope as never,
        __orvletTrustedV4Connection: undefined } as never), /local task loop owner/u);
      assert.equal(starts, 0);
    } finally { await scope.dispose(); await base.disposeAllAndWait(); }
  });
}


test("initial boundary and append cannot replace an absent observed runtime", async () => {
  let starts = 0;
  const service = createOrvletAgentService({ commandResolver: async () => { starts++; throw Error("must not start"); } });
  try {
    const unavailable = (error: unknown) => (error as { code?: string }).code === "ORVLET_AGENT_RUNTIME_UNAVAILABLE";
    await assert.rejects(service.conversationRepairBoundaryV4({ workspacePath: directory, sessionId: "s" }), unavailable);
    await assert.rejects(service.sendConversationCommandV4({ workspacePath: directory, envelope: {
      commandId: receipt.id, clientId: "host", sessionId: "s", type: "appendRepairReceipt", issuedAt: 1, payload: { receipt },
    } }), unavailable);
    assert.equal(starts, 0);
  } finally { await service.disposeAllAndWait(); }
});


test("local Stop across a pending completed-writer acknowledgment cannot publish a continuation", async () => {
  let current = true, release!: () => void, entered!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const port = createTaskLoopReceiptPort({ agent: { async sendConversationCommandV4(params) {
    entered(); await ready;
    return { commandId: params.envelope.commandId, status: "accepted", revisionAtDecision: 0,
      result: { type: "repairReceiptAppended", receiptId: receipt.id, inserted: true } } as CommandAck;
  }, async conversationRepairBoundaryV4() { return { owner: receipt.owner, busy: false }; },
  async conversationRepairReceiptsV4() { return { receipts: [], hasMore: false }; } } });
  const pending = port.append(ref, receipt, () => { if (!current) throw Error("local repair stopped"); });
  const refused = assert.rejects(pending, /stopped/u);
  await started; current = false; release(); await refused;
});


test("explicit repeated receipt append has fresh admission IDs so immutable duplicate SQL remains reachable", async () => {
  const commandIds: string[] = [], factIds: string[] = [];
  const port = createTaskLoopReceiptPort({ agent: { async sendConversationCommandV4(params) {
    commandIds.push(params.envelope.commandId);
    assert.equal(params.envelope.type, "appendRepairReceipt");
    const value = params.envelope.payload as { receipt: { id: string } }; factIds.push(value.receipt.id);
    return { commandId: params.envelope.commandId, status: "accepted", revisionAtDecision: 0,
      result: { type: "repairReceiptAppended", receiptId: value.receipt.id, inserted: commandIds.length === 1 } } as CommandAck;
  }, async conversationRepairBoundaryV4() { return { owner: receipt.owner, busy: false }; },
  async conversationRepairReceiptsV4() { return { receipts: [], hasMore: false }; } } });
  await port.append(ref, receipt, () => {}); await port.append(ref, receipt, () => {});
  assert.equal(new Set(commandIds).size, 2); assert.ok(commandIds.every((id) => id !== receipt.id));
  assert.deepEqual(factIds, [receipt.id, receipt.id]);
});
