import assert from "node:assert/strict";
import test from "node:test";
import { parseTaskLoopCommand, repairReceiptSchema, repairReceiptId, buildRepairFollowUp } from "@orvlet/shared";
import { parseCommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";

const runId = "00000000-0000-4000-8000-000000000001";
const source = { observedAt: 1, revision: null, dirty: null, changes: [], changesTruncated: false,
  unavailable: ["No source byte inventory"], sourceDigest: null };
const checked = {
  version: 1, id: repairReceiptId("task", runId, "checked:0"), runId, sessionId: "task",
  workspace: { workspacePath: "/tmp/repair", workspaceKey: "owned-workspace", workspaceIdentity: "owned-workspace" },
  owner: { logEpoch: "epoch", branchGeneration: 0 },
  observedAt: 2, iteration: 0, kind: "checked", phase: "initial", sourceBefore: source, sourceAfter: source,
  stages: [{ name: "tests", command: "pnpm test", status: "failed", exitCode: 7, durationMs: 1,
    outputTail: "stdout token\nstderr token", stdoutTail: "stdout token", stderrTail: "stderr token",
    outputTruncated: false, stdoutTruncated: false, stderrTruncated: false, tool: null }],
};

test("repair shares Ralph bounds and stages while Ralph retains its first-turn command", () => {
  const parsed = parseTaskLoopCommand('/repair --check "tests: pnpm test" --timeout 30s --times 2 fix it');
  assert.ok(parsed?.ok); assert.equal(parsed.name, "repair");
  assert.equal(parsed.command.kind, "ralph");
  assert.ok(parsed.command.kind === "ralph");
  assert.equal(parsed.command.repair, true); assert.equal(parsed.command.check.timeoutMs, 30000);
  assert.deepEqual(parsed.command.check.stages, [{ name: "tests", command: "pnpm test" }]);
  assert.equal(parseTaskLoopCommand('/repair --check "pnpm test" --times 51 fix it')?.ok, false);
  assert.equal(parseTaskLoopCommand('/repair fix it')?.ok, false);
  const ralph = parseTaskLoopCommand('/ralph --check "pnpm test" fix it');
  assert.ok(ralph?.ok && ralph.command.kind === "ralph");
  assert.equal(ralph.command.repair, undefined);
});

test("repair receipt validates canonical task/workspace/id and unavailable byte observations", () => {
  assert.equal(repairReceiptSchema.safeParse(checked).success, true);
  for (const changed of [
    { ...checked, workspace: { ...checked.workspace, workspaceKey: "/tmp/repair" } },
    { ...checked, sessionId: "different-task" },
    { ...checked, iteration: 1 },
    { ...checked, sourceBefore: { ...source, sourceDigest: "invented-head-proof" } },
    { ...checked, privateUnknown: "not in protocol" },
  ]) assert.equal(repairReceiptSchema.safeParse(changed).success, false);
  const receipt = repairReceiptSchema.parse(checked);
  assert.equal(receipt.kind, "checked"); assert.ok(receipt.kind === "checked");
  const text = buildRepairFollowUp("Fix the actual failure", receipt);
  assert.match(text, /before the first agent turn/u); assert.match(text, /Command \(unchanged\): pnpm test/u);
  assert.match(text, /Exit code: 7/u); assert.match(text, /stdout token/u); assert.match(text, /stderr token/u);
  assert.match(text, /current permissions/u);
  // Row 1456: the follow-up names the folder the check runs in, so a fix is not written to the scratch folder.
  assert.ok(text.includes(`The check runs in: ${receipt.workspace.workspacePath}. Make the fix there;`), text);
  assert.match(text, /scratch folder, are not seen by the check/u);
});

test("admitted repair command has a closed, typed payload", () => {
  const envelope = { commandId: "cmd", clientId: "host", sessionId: "task", type: "appendRepairReceipt", payload: { receipt: checked }, issuedAt: 2 };
  assert.equal(parseCommandEnvelope(envelope).ok, true);
  assert.equal(parseCommandEnvelope({ ...envelope, payload: { receipt: checked, provider: "override" } }).ok, false);
  assert.equal(parseCommandEnvelope({ ...envelope, payload: { receipt: { ...checked, kind: "pretend-passed" } } }).ok, false);
});


test("stage observations refuse fabricated pass or unrun execution facts", () => {
  for (const stage of [
    { ...checked.stages[0], status: "passed" },
    { ...checked.stages[0], status: "failed", exitCode: 0 },
    { ...checked.stages[0], status: "not-run" },
    { ...checked.stages[0], durationMs: null },
    { ...checked.stages[0], stdoutTail: null },
  ]) assert.equal(repairReceiptSchema.safeParse({ ...checked, stages: [stage] }).success, false);
});
