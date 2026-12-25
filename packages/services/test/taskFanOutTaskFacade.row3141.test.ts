// The existing task facade forwards frozen profile permissions and Turbo to session creation.
// The session peer is synthetic; SQLite lives exclusively in this test's temporary directory.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORVLET_PROTOCOL_NAME, ORVLET_PROTOCOL_VERSION, orvletSessionStateSnapshotSchema } from "@orvlet/shared";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { setDataBaseDir } from "../src/paths.js";

test("ordinary task creation preserves frozen permission profile, model and Turbo mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-fanout-facade-"));
  setDataBaseDir(dir);
  const index = new TaskIndexRepo(join(dir, "index.sqlite"));
  const calls: any[] = [];
  const disposable = () => ({ dispose() {} });
  const service = createOrvletTaskServiceAdapter({
    taskIndexRepo: index,
    taskIndexSyncer: { onSessionTerminalEvent: disposable, onSessionReadyEvent: disposable,
      ensureSessionSubscription() {}, getWorkspaceEmitter: () => ({ fire() {} }), emitWorkspaceTaskListChanged() {}, disposeAll() {} } as never,
    orvletAgentService: {
      async createSession(input: any) {
        calls.push(input);
        return orvletSessionStateSnapshotSchema.parse({
          protocol: { name: ORVLET_PROTOCOL_NAME, version: ORVLET_PROTOCOL_VERSION },
          session: { sessionId: "fixture-session", workspace: { workspacePath: dir, workspaceKey: dir },
            sessionKind: "interactive", title: "Fixture", mode: input.mode, status: "idle", createdAt: 1, updatedAt: 1 },
          settings: { model: { available: [], current: input.model }, thoughtLevel: { enabled: false, available: [] }, mode: { current: input.mode } },
          projection: { sessionId: "fixture-session", status: "idle", mode: input.mode, turnCount: 0,
            totalTokenCount: 0, contextUsed: 0, contextWindow: 200000, pendingPermissions: [], activeToolCalls: [], backgroundJobs: [] },
          runtime: { eventSeq: 0, stateRevision: 0, pendingRequestIds: [] }, messages: [],
        });
      }, disposeAll() {},
    } as never,
  });
  try {
    await service.createTask({ workspacePath: dir, mode: "turbo", modelSelection: { providerId: "fixture", modelId: "model", options: { reasoningLevel: "default" } },
      permissionProfile: { id: "read-only" }, agentProfile: "custom:reviewer", deferPersistenceUntilFirstPrompt: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mode, "turbo");
    assert.deepEqual(calls[0].permissionProfile, { id: "read-only" });
    assert.equal(calls[0].agentProfile, "custom:reviewer");
    assert.equal(calls[0].model.modelId, "model");
    assert.equal(calls[0].persistence, "deferred");
  } finally {
    service.disposeAll(); index.close(); setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  }
});
