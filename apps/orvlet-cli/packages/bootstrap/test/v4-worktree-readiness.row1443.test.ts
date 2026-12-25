// In-process production protocol/runtime, actual temporary Git/environment runner, and a scripted
// loopback provider. No Electron, native window, OS input, external service or real credentials.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import test from "node:test";
import { worktreeReadinessRequestSchema } from "@orvlet/shared";
import { createGitWorktreeService } from "../../../../../packages/services/src/git/worktreeService.js";
import { createEnvironmentService } from "../../../../../packages/services/src/environments/environmentService.js";
import { createMemoryProjectEnvironmentRecordStore } from "../../../../../packages/services/src/environments/environmentTrustStore.js";
import { setGitRepositoryTrustResolver } from "../../../../../packages/services/src/git/repositoryTrustRegistry.js";
import { startProtocolAgent, requestText, type ProtocolAgentHarness } from "./v4-host-harness.ts";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" } })).stdout.trim();
type Item = { queueItemId: string; text: string; sourceCommandId?: string; dispatch: { state: string } };
function queue(harness: ProtocolAgentHarness, sessionId: string): Item[] {
  let items: Item[] = [];
  for (const wire of harness.host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as { queue?: { items: Item[] } } | undefined;
    if (payload.kind === "snapshot" && snapshot?.queue) items = snapshot.queue.items;
    for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: { queue?: { items: Item[] } } }>) {
      if (delta.op === "state.updated" && delta.patch?.queue) items = delta.patch.queue.items;
    }
  }
  return items;
}

/** Latest sessions-index summary per session for the checkout's topic. */
function indexSummary(harness: ProtocolAgentHarness, topic: string, sessionId: string): Record<string, unknown> | undefined {
  const byId = new Map<string, Record<string, unknown>>();
  for (const wire of harness.host.frames) {
    if (wire.topic !== topic) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as { sessions?: Array<Record<string, unknown>> } | undefined;
    if (payload.kind === "snapshot") {
      byId.clear();
      for (const session of snapshot?.sessions ?? []) byId.set(String(session.sessionId), session);
    }
    for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
      const session = delta.session as Record<string, unknown> | undefined;
      if (delta.op === "session.upserted" && session) byId.set(String(session.sessionId), session);
      if (delta.op === "session.removed") byId.delete(String(delta.sessionId));
    }
  }
  return byId.get(sessionId);
}

async function subscribeIndex(harness: ProtocolAgentHarness, checkout: string): Promise<string> {
  const topic = `sessions-index/${checkout}`;
  const subscribed = await harness.host.call("v4/conversation/subscribe", { topic, connectionId: `index-${randomUUID()}`, clientMode: "desktop-continuous" });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
  return topic;
}

async function queueCommand(harness: ProtocolAgentHarness, sessionId: string, type: string, payload: Record<string, unknown>) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const ack = await harness.host.command(type, sessionId, payload, harness.host.casBase(sessionId));
    if (ack.status !== "stale") return ack;
    await harness.host.waitFor(() => harness.host.casBase(sessionId).baseRevision >= Number(ack.revisionAtDecision), 10_000, "the latest owner revision");
  }
  throw new Error("Queue owner revision did not settle");
}

async function fixture(t: test.TestContext) {
  let environment!: ReturnType<typeof createEnvironmentService>;
  let worktrees!: ReturnType<typeof createGitWorktreeService>;
  let checkout = "";
  let repo = "";
  let release = "";
  const harness = await startProtocolAgent(() => ({ text: "Readiness answer" }), { prepareHome: async (home) => {
    // All state remains in this harness's disposable home; the provider binds an allocated loopback
    // port and the real runtime uses this home's dedicated SQLite database and in-memory stdio.
    repo = await realpath(home.workspace);
    release = join(await realpath(home.home), "release-setup");
    await mkdir(join(repo, ".orvlet"), { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, ".orvlet", "environment.toml"), `version = 1\n[setup]\nscript = '''while [ ! -e "$ORVLET_SOURCE_WORKSPACE_PATH/../release-setup" ]; do sleep 0.02; done'''\n`);
    await writeFile(join(repo, "answer.txt"), "41\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "fixture");
    setGitRepositoryTrustResolver(async () => "trusted");
    environment = createEnvironmentService({ records: createMemoryProjectEnvironmentRecordStore(), folderTrust: { isAutomationAllowed: async () => true }, baseEnv: { PATH: process.env.PATH } });
    const current = await environment.getProjectEnvironment({ workspacePath: repo });
    assert.equal(current.file.status, "ok");
    await environment.enableProjectEnvironment({ workspacePath: repo, contentHash: current.file.status === "ok" ? current.file.contentHash : "" });
    worktrees = createGitWorktreeService({ managedRoot: () => join(home.home, "worktrees"), environmentHooks: environment });
    checkout = (await worktrees.create({ workspacePath: repo, taskId: "submitted" })).worktreePath;
    home.env.ORVLET_HOST_WORKTREE_READINESS = "1";
    process.env.ORVLET_HOST_WORKTREE_READINESS = "1";
  } });
  const method = "interaction/worktreeReadiness";
  harness.host.heldServerRequestMethods.add(method);
  let cursor = 0;
  const requests: Array<{ wait?: boolean }> = [];
  // Reply on the normal Host request channel using the actual owning service. No queue frames,
  // model events, phase completion or command receipts are injected.
  harness.host.output.on("data", () => {
    while (cursor < harness.host.serverRequests.length) {
      const request = harness.host.serverRequests[cursor++];
      if (request?.method !== method) continue;
      void (async () => {
        const parsed = worktreeReadinessRequestSchema.parse(request.params);
        assert.equal(parsed.workspace.workspacePath, checkout);
        assert.equal(parsed.workspace.workspaceIdentity?.trim() ?? "", "");
        requests.push(parsed);
        const readiness = await worktrees.getReadiness(parsed.workspace, parsed.wait);
        if (!harness.host.input.writableEnded) harness.host.input.write(`${JSON.stringify({ id: request.id, result: { readiness } })}\n`);
      })().catch((error) => {
        if (!harness.host.input.writableEnded) harness.host.input.write(`${JSON.stringify({ id: request.id, error: { code: -32000, message: String(error) } })}\n`);
      });
    }
  });
  t.after(async () => {
    await writeFile(release, "release\n");
    await environment.disposeAllAndWait();
    await harness.close();
    setGitRepositoryTrustResolver(null);
  });
  const db = new DatabaseSync(harness.home.env.ORVLET_SESSION_DB_PATH!);
  t.after(() => db.close());
  return { harness, worktrees, checkout, environment, repo, release, requests, db };
}

test("submitted first input stays durable with zero provider requests; actual setup success promotes it once", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const indexTopic = await subscribeIndex(f.harness, f.checkout);
  const commandId = randomUUID();
  const payload = { workspaceId: f.checkout, config: { mode: "build" }, firstInput: { text: "First input [[ORIGINAL]]" } };
  const accepted = await f.harness.host.command("createSession", null, payload, { commandId });
  assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
  const sessionId = (accepted.result as { sessionId: string }).sessionId;
  await f.harness.host.subscribe(sessionId);
  await f.harness.host.waitFor(() => queue(f.harness, sessionId).length === 1, 10_000, "held durable first input");
  // The held task is listed: still a draft (no turn), but marked as holding submitted input.
  await f.harness.host.waitFor(() => indexSummary(f.harness, indexTopic, sessionId)?.hasQueuedInput === true, 10_000, "held task listed in the sessions index");
  const held = indexSummary(f.harness, indexTopic, sessionId)!;
  assert.equal(held.phase, "draft");
  assert.equal((await f.worktrees.getReadiness({ workspacePath: f.checkout }))?.phase, "setup");
  assert.equal(f.harness.model.requests.length, 0, "no provider request before trusted setup success");
  const before = f.db.prepare("select id, status, payload from session_input where session_id = ?").all(sessionId);
  assert.equal(before.length, 1);
  assert.equal(before[0]?.status, "admitted");
  assert.equal(before[0]?.id, `queue_${commandId}`);
  assert.match(String(before[0]?.payload), /ORIGINAL/u);
  const replay = await f.harness.host.command("createSession", null, payload, { commandId });
  assert.equal(replay.status, "duplicate");
  assert.equal(f.db.prepare("select count(*) as n from session_input where session_id = ?").get(sessionId)?.n, 1);
  await writeFile(f.release, "release\n");
  await f.harness.host.waitForAnswer(sessionId, "Readiness answer");
  assert.equal(f.harness.model.turnRequests.length, 1);
  assert.match(requestText(f.harness.model.turnRequests[0]!), /ORIGINAL/u);
  assert.equal(queue(f.harness, sessionId).length, 0);
  await f.harness.host.waitFor(() => indexSummary(f.harness, indexTopic, sessionId)?.phase !== "draft", 10_000, "promoted task leaves draft");
  assert.equal(indexSummary(f.harness, indexTopic, sessionId)?.hasQueuedInput, undefined);
  const after = f.db.prepare("select id, status from session_input where session_id = ?").all(sessionId);
  assert.equal(after.length, 1);
  assert.equal(after[0]?.id, before[0]?.id);
  assert.equal(after[0]?.status, "promoted");
  assert.ok(f.requests.some((request) => request.wait), "Host setup completion is observed through the bounded stdio read");
  const metadata = await readFile(join(f.checkout, "..", ".meta", "submitted.json"), "utf8");
  assert.doesNotMatch(metadata, /ORIGINAL|while \[/u);
});

test("unsent session does not submit; editing/removing a held item remains authoritative after setup success", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const indexTopic = await subscribeIndex(f.harness, f.checkout);
  const draft = await f.harness.host.command("createSession", null, { workspaceId: f.checkout, config: { mode: "build" } });
  const sessionId = (draft.result as { sessionId: string }).sessionId;
  await f.harness.host.subscribe(sessionId);
  assert.equal(queue(f.harness, sessionId).length, 0);
  // An unsent draft is never marked as holding input, so it is never listed as a task.
  assert.equal(indexSummary(f.harness, indexTopic, sessionId)?.hasQueuedInput, undefined);
  assert.equal(f.harness.model.requests.length, 0);
  assert.equal(f.db.prepare("select count(*) as n from session_input where session_id = ?").get(sessionId)?.n, 0);
  assert.equal(f.requests.length, 0, "draft creation does not read readiness or submit input");
  await f.harness.host.command("sendText", sessionId, { text: "Do not send [[DISCARDED]]" });
  await f.harness.host.waitFor(() => queue(f.harness, sessionId).length === 1, 10_000, "held submitted input");
  await f.harness.host.waitFor(() => indexSummary(f.harness, indexTopic, sessionId)?.hasQueuedInput === true, 10_000, "held input listed");
  const item = queue(f.harness, sessionId)[0]!;
  const edit = await queueCommand(f.harness, sessionId, "editQueueItem", { queueItemId: item.queueItemId, newText: "Do not send [[EDITED]]" });
  assert.equal(edit.status, "accepted", JSON.stringify(edit));
  const removed = await queueCommand(f.harness, sessionId, "deleteQueueItem", { queueItemId: item.queueItemId });
  assert.equal(removed.status, "accepted", JSON.stringify(removed));
  await f.harness.host.waitFor(() => queue(f.harness, sessionId).length === 0, 10_000, "discarded held item");
  await writeFile(f.release, "release\n");
  assert.equal((await f.worktrees.getReadiness({ workspacePath: f.checkout }, true))?.phase, "ready");
  await f.harness.host.waitFor(() => f.requests.some((request) => request.wait), 10_000, "setup observer");
  assert.equal(f.harness.model.requests.length, 0);
  assert.equal(f.db.prepare("select status from session_input where session_id = ?").get(sessionId)?.status, "cancelled");
});
