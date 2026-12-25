// Process fixture only: real worktrees, task facade, SQLite store and CommandInbox; no model runs.
import assert from "node:assert/strict";
import { requireSession } from "../../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/server-types.js";
import { AgentRuntime } from "../../../../apps/orvlet-cli/packages/core/dist/index.js";
import { InMemorySessionEventStore, createRootTraceContext } from "../../../../apps/orvlet-cli/packages/contracts/dist/index.js";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSqliteSessionStore } from "../../../../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.js";
import { acceptTaskCreation, matchesTaskCreation } from "../../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/task-creation-receipt.js";
import { CommandInbox } from "../../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/command-inbox.js";
import { loadPersistentCommandFacts } from "../../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/persistent-command-facts.js";
import { orvletSessionCreateParamsSchema, orvletSessionStateSnapshotSchema, ORVLET_PROTOCOL_NAME, ORVLET_PROTOCOL_VERSION, resolveWorkspaceKey } from "@orvlet/shared";
import type { TaskFanOutRequest } from "@orvlet/shared";
import { createGitWorktreeService } from "../../src/git/worktreeService.js";
import { createOrvletTaskServiceAdapter } from "../../src/orvlet-agent/orvletTaskServiceAdapter.js";
import { TaskIndexRepo } from "../../src/session/taskIndexRepo.js";
import { setDataBaseDir } from "../../src/paths.js";
import { createTaskFanOutService } from "../../src/task-fan-out/taskFanOutService.js";
import { createTaskFanOutStore } from "../../src/task-fan-out/taskFanOutStore.js";

const [root, fault = "none"] = process.argv.slice(2) as [string, string];
setDataBaseDir(root);
const request = JSON.parse(await readFile(join(root, "request.json"), "utf8")) as TaskFanOutRequest;
const gitProject = !request.workspaceIdentity || await readFile(join(root, "git-project"), "utf8").then(() => true, () => false);
const store = createSqliteSessionStore({ dbPath: join(root, "runtime.sqlite") });
const index = new TaskIndexRepo(join(root, "index.sqlite"));
const records = await store.listSessions({ includeArchived: true });
const ids = new Set(records.map((record) => String(record.id)));
let admissions = 0;
const activeSessions = new Map<string, unknown>();
const inbox = new CommandInbox({
  getRevision: (id) => ids.has(id) ? 0 : null,
  getLogEpoch: () => "fixture-epoch",
  lookupTranscriptCommand: async (key) => {
    if (!key.sessionId) return null;
    const facts = await loadPersistentCommandFacts(store, key.sessionId as never, { discardAdmittedOnLoad: true });
    return facts.transcript?.find((fact) => fact.commandId === key.commandId) ??
      facts.discarded?.find((fact) => fact.commandId === key.commandId) ?? null;
  },
  admitRun: async () => { admissions++; return { verdict: "allow" }; },
});
async function admit(envelope: any) {
  const outcome = await inbox.handle(envelope);
  if (outcome.kind === "ack") return outcome.ack;
  assert.equal(outcome.envelope.type, "sendText");
  const payload = outcome.envelope.payload as any;
  assert.equal(payload.text, request.prompt);
  assert.deepEqual(payload.toolDisallowlist, request.toolDenylist);
  const sessionID = outcome.envelope.sessionId as never;
  await store.saveSessionInput({ id: outcome.queueItemId, sessionID, kind: "prompt", delivery: "startNow",
    payload: { text: payload.text, conversationInputIntent: { sourceCommandId: envelope.commandId },
      attachments: payload.attachments, toolDisallowlist: payload.toolDisallowlist } });
  const messageID = `msg-${randomUUID()}` as never;
  await store.promoteSessionInput({ id: outcome.queueItemId, sessionID,
    message: { id: messageID, sessionID, role: "user", time: { created: Date.now() }, agent: "fixture",
      anchor: { sourceCommandId: envelope.commandId } } as never,
    parts: [{ id: `part-${randomUUID()}`, sessionID, messageID, type: "text", text: payload.text }] as never });
  outcome.settle({ status: "accepted" });
  if (fault === "prompt") process.exit(77);
  return { ...outcome.ack, status: "accepted" };
}
const disposable = () => ({ dispose() {} });
const agent = {
  async createSession(input: any) {
    assert.equal(input.persistence, undefined, "fan-out uses persistent ordinary sessions");
    assert.equal(input.mode, request.mode);
    assert.deepEqual(input.permissionProfile, request.permissionProfile);
    assert.equal(input.agentProfile, request.agentProfile);
    assert.equal(input.remoteSessionId, request.remoteSessionId);
    const sessionId = `session-${randomUUID()}`;
    const workspace = { workspacePath: input.workspacePath, workspaceKey: resolveWorkspaceKey(input),
      ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}) };
    const snapshot = orvletSessionStateSnapshotSchema.parse({
      protocol: { name: ORVLET_PROTOCOL_NAME, version: ORVLET_PROTOCOL_VERSION },
      session: { sessionId, traceId: input.sessionTraceId, workspace, sessionKind: "interactive", title: "Identical fixture titles",
        mode: input.mode, status: "idle", createdAt: 1, updatedAt: 1 },
      settings: { model: { available: [], current: input.model }, thoughtLevel: { enabled: false, available: [] }, mode: { current: input.mode } },
      projection: { sessionId, status: "idle", mode: input.mode, turnCount: 0, totalTokenCount: 0, contextUsed: 0,
        contextWindow: 200000, pendingPermissions: [], activeToolCalls: [], backgroundJobs: [] },
      runtime: { eventSeq: 0, stateRevision: 0, pendingRequestIds: [] }, messages: [],
    });
    // Fixture runtime snapshot is durable before its actual task row, just like creation config.
    await writeFile(join(root, `${sessionId}.json`), JSON.stringify(snapshot));
    await writeFile(join(root, `${sessionId}-input.json`), JSON.stringify(input));
    const runtime = new AgentRuntime(sessionId as never, {
      mcp: { enabled: false }, promptProfile: "full", workingDirectory: input.workspacePath,
      workspacePath: input.workspacePath, workspaceIdentity: input.workspaceIdentity,
      modelSelection: input.model, mode: input.mode, memory: { enabled: false },
    } as never, { eventStore: new InMemorySessionEventStore(), sessionStore: store,
      traceContext: createRootTraceContext({ sessionId: sessionId as never, traceId: input.sessionTraceId }),
      modelFactory: () => { throw new Error("Model inference is forbidden in this fixture."); } });
    await runtime.ensureSessionPersistedForExternalActivity("New session");
    ids.add(sessionId);
    if (fault === "task-incomplete") process.exit(77);
    const createParams = orvletSessionCreateParamsSchema.parse({ workspace, creationOperation: input.creationOperation,
      mode: input.mode, model: input.model, thoughtLevel: input.thoughtLevel,
      agentProfile: input.agentProfile, permissionProfile: input.permissionProfile });
    await acceptTaskCreation(store, runtime, sessionId, input.sessionTraceId, createParams);
    runtime.beginShutdown();
    if (fault === "task") process.exit(77); // Accepted actual task, before the Host sees its id.
    return snapshot;
  },
  async listSessions(input: any) {
    const found = await store.listSessions({ traceID: input.traceId, directory: input.workspacePath,
      includeArchived: input.includeArchived, limit: input.limit });
    const accepted = (await Promise.all(found.map(async (row) =>
      await matchesTaskCreation(store, row, input.creationOperation) ? row : null))).filter((row) => row !== null);
    return await Promise.all(accepted.filter((row) => (row.workspaceID?.trim() || row.path || row.directory) === resolveWorkspaceKey(input))
      .map(async (row) => (orvletSessionStateSnapshotSchema.parse(JSON.parse(await readFile(join(root, `${row.id}.json`), "utf8")))).session));
  },
  async resumeSession(input: any) {
    // Synthetic resume port restores the persisted snapshot; production active-read admission is real.
    activeSessions.set(input.sessionId, {});
    return agent.readSession(input);
  },
  async readSession(input: any) {
    requireSession({ sessions: activeSessions, deps: {} } as never, input.sessionId);
    return orvletSessionStateSnapshotSchema.parse(JSON.parse(await readFile(join(root, `${input.sessionId}.json`), "utf8")));
  },
  sendConversationCommandV4: async (input: any) => admit(input.envelope),
  async sendPrompt(input: any) {
    assert.equal(input.remoteSessionId, request.remoteSessionId);
    assert.equal(input.attachments.length, request.attachments!.length);
    for (const attachment of input.attachments) {
      assert.equal(await readFile(attachment.localPath, "utf8"), "frozen attachment");
    }
    const ack = await admit({ type: "sendText", sessionId: input.sessionId, commandId: input.inputId,
      clientId: "fixture-host", issuedAt: Date.now(), payload: { text: input.content, toolDisallowlist: input.toolDenylist,
        attachments: input.attachments.map((attachment: any) => ({ ref: attachment.localPath, fileName: attachment.filename,
          mime: attachment.mimeType, bytes: attachment.sizeBytes })) } });
    assert.ok(["accepted", "noop", "duplicate"].includes(ack.status), JSON.stringify(ack));
    return {};
  },
  disposeAll() {},
};
const tasks = createOrvletTaskServiceAdapter({ taskIndexRepo: index, orvletAgentService: agent as never,
  taskIndexSyncer: { onSessionTerminalEvent: disposable, onSessionReadyEvent: disposable,
    ensureSessionSubscription() {}, getWorkspaceEmitter: () => ({ fire() {} }), emitWorkspaceTaskListChanged() {}, disposeAll() {} } as never });
const worktrees = createGitWorktreeService({ managedRoot: () => join(root, "worktrees") });
const service = createTaskFanOutService({ store: createTaskFanOutStore(() => join(root, "batches")),
  git: { repoRoot: async () => gitProject ? request.workspacePath : null },
  worktrees: { reconcileCreation: (input) => worktrees.reconcileCreation(input),
    async create(input) { const result = await worktrees.create(input); if (fault === "worktree") process.exit(77); return result; } },
  tasks });
try {
  const result = await service.startFanOut(request);
  await writeFile(join(root, "result.json"), JSON.stringify({ result, admissions }));
  assert.equal(result.status, "started", JSON.stringify(result));
} finally {
  tasks.disposeAll(); index.close(); store.close(); setDataBaseDir(null);
}
