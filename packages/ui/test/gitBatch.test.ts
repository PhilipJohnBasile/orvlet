import assert from "node:assert/strict";
import test from "node:test";
import type { IGitService, IServiceAccessor } from "@orvlet/services";
import type { GitBatchPlan, GitBatchResult, GitBatchRun } from "@orvlet/shared";
import { batchOwner, batchTargetKey, executeSelectedBatch, type BatchOwnerState, type BatchRow, type BatchTarget } from "../src/git-batch/batchModel.js";
const target = (identity?: string, session?: string): BatchTarget => ({ workspacePath: "/same/path", workspaceIdentity: identity, remoteSessionId: session, remoteName: "origin", label: identity ?? "local", isRemote: Boolean(identity || session) });
function plan(value: BatchTarget): GitBatchPlan { return { target: { workspacePath: value.workspacePath, ...(value.workspaceIdentity ? { workspaceIdentity: value.workspaceIdentity } : {}), ...(value.remoteSessionId ? { remoteSessionId: value.remoteSessionId } : {}), remoteName: "origin" }, repoRoot: value.workspacePath, repositoryId: "a".repeat(64), stateHash: "b".repeat(64), branch: "main", upstreamBranch: "main", head: "c".repeat(40), remotes: ["origin"], pullBlocked: null }; }
const result: GitBatchResult = { action: "fetch", repositoryId: "a".repeat(64), status: "completed", beforeHead: "c".repeat(40), afterHead: "c".repeat(40), message: "Fetched" };
function services(gitService: Partial<IGitService>): IServiceAccessor { return { gitService } as IServiceAccessor; }
test("same-path repositories route to distinct exact Hosts and disconnected or rebound sessions never fall back locally", () => {
  const local = services({}), a = services({}), b = services({});
  const state: BatchOwnerState = { baseServices: local, sessionsById: { a: { services: a }, b: { services: b } }, sessionIdByWorkspaceIdentity: { "host-a/repo": "a", "host-b/repo": "b" } };
  assert.equal(batchOwner(target(), state), local.gitService); assert.equal(batchOwner(target("host-a/repo", "a"), state), a.gitService);
  assert.equal(batchOwner(target("host-b/repo", "b"), state), b.gitService);
  assert.notEqual(batchTargetKey(target("host-a/repo", "a")), batchTargetKey(target("host-b/repo", "b")));
  assert.throws(() => batchOwner(target("host-a/repo", "b"), state), /changed/);
  assert.throws(() => batchOwner(target("host-a/repo", "a"), { ...state, sessionsById: {} }), /disconnected/);
  assert.throws(() => batchOwner({ ...target("host-a/repo", "a"), isRemote: false }, state), /cannot be routed/);
  assert.throws(() => batchOwner(target("host-a/repo", "a"), { ...state, sessionIdByWorkspaceIdentity: {} }), /changed/);
});
test("selected requests retain each failure and success, preserve exact identity/session and never retry", async () => {
  const calls: GitBatchRun[] = [], rows: BatchRow[] = [], patches: Record<string, Partial<BatchRow>> = {};
  const service = services({ runBatchRepository: async (request) => { calls.push(request); if (request.workspaceIdentity === "host-a/repo") throw new Error("Remote disconnected"); return result; } }).gitService;
  for (const value of [target("host-a/repo", "a"), target("host-b/repo", "b")]) rows.push({ target: value, plan: plan(value), inspectedOwner: service });
  await executeSelectedBatch({ rows, action: "fetch", owner: () => service, blocked: () => false, publish: (key, patch) => { patches[key] = { ...patches[key], ...patch }; } });
  assert.equal(calls.length, 2); assert.equal(calls[0]!.remoteSessionId, "a"); assert.equal(calls[1]!.workspaceIdentity, "host-b/repo");
  assert.match(patches[batchTargetKey(rows[0]!.target)]!.operationError!, /disconnected/); assert.deepEqual(patches[batchTargetKey(rows[1]!.target)]!.result, result);
  assert.ok(Object.values(patches).every((r) => r.pending === false));
});
test("running tasks, changed inspection owner and mismatched plan target are refused before service invocation", async () => {
  let calls = 0; const service = services({ runBatchRepository: async () => { calls++; return result; } }).gitService;
  const original = target("host-a/repo", "a"), row = { target: original, plan: plan(original), inspectedOwner: service };
  for (const [input, blocked] of [[row, true], [{ ...row, inspectedOwner: services({}).gitService }, false], [{ ...row, plan: plan(target("host-b/repo", "b")) }, false]] as const) {
    const errors: string[] = []; await executeSelectedBatch({ rows: [input], action: "fetch", owner: () => service, blocked: () => blocked, publish: (_key, patch) => { if (patch.operationError) errors.push(patch.operationError); } }); assert.equal(errors.length, 1);
  }
  assert.equal(calls, 0);
});
