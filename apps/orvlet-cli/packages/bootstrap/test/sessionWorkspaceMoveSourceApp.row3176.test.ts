import { TaskIndexRepo } from "../../../../../packages/services/src/session/taskIndexRepo.js";
import { createOrvletTaskServiceAdapter } from "../../../../../packages/services/src/orvlet-agent/orvletTaskServiceAdapter.js";
import { setDataBaseDir } from "../../../../../packages/services/src/paths.js";
// Disposable source-runtime acceptance: real app bootstrap and SQLite, scripted loopback provider.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.js";
import { createAcpHome, startFakeModel } from "./acp-harness.js";
type Message = Record<string, unknown> & { id?: number | string; method?: string; error?: { message?: string } };

class FakeHost {
  readonly frames: Array<Record<string, any>> = [];
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly clientId = randomUUID();
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number | string, (message: Message) => void>();

  constructor() {
    this.output.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let index: number;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim()) this.receive(JSON.parse(line) as Message);
      }
    });
  }

  private receive(message: Message): void {
    if (message.method === "v4/conversation/frame") { this.frames.push(message.params as Record<string, any>); return; }
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        const result =
          message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {};
        this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      }
      return;
    }
    if (message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }

  call(method: string, params?: unknown, timeoutMs = 20_000): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${method} got no response`)), timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
    });
    this.input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }

  async command(type: string, sessionId: string | null, payload: Record<string, unknown>) {
    const response = await this.call("v4/command", {
      commandId: randomUUID(),
      clientId: this.clientId,
      sessionId,
      type,
      payload,
      issuedAt: Date.now(),
    });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result as { status: string; reasonCode?: string; result?: unknown };
  }

  async waitForAssistantText(sessionId: string, text: string): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 30_000) {
      const response = await this.call("session/messages", { sessionId });
      const messages = (response.result as { messages?: Array<{ info: { role: string }; parts: Array<{ type: string; text?: string }> }> })
        ?.messages;
      if (
        messages?.some(
          (message) => message.info.role === "assistant" && message.parts.some((part) => part.type === "text" && part.text?.includes(text)),
        )
      ) {
        return;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error(`no assistant reply containing ${text}`);
  }
}

test("source app moves a disposable saved task, cold-resumes only at destination and refuses a running move", { timeout: 120_000 }, async () => {
  const model = await startFakeModel([{ text: ["Before move."] }, { text: ["After move."] }, { stall: true }]);
  const home = await createAcpHome(model.port);
  const destination = join(home.workspace, "destination with space ");
  await mkdir(destination);
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "row3176-source-proof" });
  try {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await new Promise(resolve => setTimeout(resolve, 25));
    await host.command("sendText", sessionId, { text: "Say before move" });
    await host.waitForAssistantText(sessionId, "Before move.");
    const move = { taskId: sessionId, source: { workspacePath: home.workspace }, destination: { workspacePath: destination } };
    const sourceTopic = `sessions-index/${home.workspace}`;
    const subscribed = await host.call("v4/conversation/subscribe", { topic: sourceTopic, connectionId: `index-${randomUUID()}`, clientMode: "desktop-continuous" });
    assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
    const storedIdentity = await host.call("session/list", { workspace: { workspacePath: home.workspace, workspaceKey: home.workspace }, sessionIds: [sessionId] });
    const liveIdentity = host.frames.flatMap(wire => wire.topic === sourceTopic ? wire.frame?.payload?.snapshot?.sessions ?? [] : []).find((session: any) => session.sessionId === sessionId);
    assert.ok(liveIdentity);
    assert.equal(liveIdentity.createdAt, (storedIdentity.result as any).sessions[0].createdAt, "live identity uses the exact persisted creation time, not the provisional record clock");
    const destinationTopic = `sessions-index/${destination}`;
    const destinationSubscribed = await host.call("v4/conversation/subscribe", { topic: destinationTopic, connectionId: `destination-${randomUUID()}`, clientMode: "desktop-continuous" });
    assert.equal(destinationSubscribed.error, undefined);
    const moved = await host.call("session/moveWorkspace", move);
    assert.equal(moved.error, undefined, JSON.stringify(moved.error));
    assert.deepEqual(moved.result, { taskId: sessionId, workspacePath: destination });
    assert.ok(host.frames.some((wire) => wire.topic === sourceTopic && wire.frame?.payload?.deltas?.some((delta: any) => delta.op === "session.removed" && delta.sessionId === sessionId)), "the old live index removes the task after deactivation");
    const oldList = await host.call("session/list", { workspace: { workspacePath: home.workspace, workspaceKey: home.workspace } });
    assert.deepEqual((oldList.result as any).sessions, []);
    const unscopedRefresh = await host.call("session/list", { refreshIndex: true });
    assert.equal((unscopedRefresh.error as any)?.code, -32602, "index refresh requires exact scope and bounded ids");
    const newList = await host.call("session/list", { workspace: { workspacePath: destination, workspaceKey: destination }, sessionIds: [sessionId], refreshIndex: true });
    assert.equal(newList.error, undefined, JSON.stringify(newList.error));
    assert.ok(host.frames.some((wire) => wire.topic === destinationTopic && wire.frame?.payload?.deltas?.some((delta: any) => delta.op === "session.upserted" && delta.session?.sessionId === sessionId)), "the existing destination subscriber receives the moved task without resume");
    assert.ok((newList.result as any).sessions.some((session: any) => session.sessionId === sessionId));
    const stale = await host.call("session/resume", { sessionId, workspace: { workspacePath: home.workspace, workspaceKey: home.workspace } });
    assert.match(String(stale.error?.message), /stale/u);
    const resumed = await host.call("session/resume", { sessionId, workspace: { workspacePath: destination, workspaceKey: destination } });
    assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
    await host.waitForAssistantText(sessionId, "Before move.");
    const sent = await host.command("sendText", sessionId, { text: "Say after move" });
    assert.equal(sent.status, "accepted");
    await host.waitForAssistantText(sessionId, "After move.");
    await host.command("sendText", sessionId, { text: "Keep working" });
    const busy = await host.call("session/moveWorkspace", { taskId: sessionId, source: move.destination, destination: move.source });
    assert.match(String(busy.error?.message), /still working|finish|queued/u);
    await host.command("stop", sessionId, {});
  } finally {
    host.input.end(); await agent.catch(() => undefined);
    await model.close(); await home.cleanup();
  }
});


test("real runtime binding repairs a destination populated by sync after an injected index failure", { timeout: 120_000 }, async () => {
  const model = await startFakeModel([{ text: ["Durable repair source."] }]);
  const home = await createAcpHome(model.port);
  const destination = join(home.workspace, "repaired destination"); await mkdir(destination);
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "row3176-index-repair" });
  let service: ReturnType<typeof createOrvletTaskServiceAdapter> | undefined;
  try {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
    const taskId = (created.result as { sessionId: string }).sessionId;
    await host.command("sendText", taskId, { text: "Say durable repair source" });
    await host.waitForAssistantText(taskId, "Durable repair source.");
    const params = { taskId, source: { workspacePath: home.workspace }, destination: { workspacePath: destination } };
    const listed = await host.call("session/list", { workspace: { ...params.source, workspaceKey: home.workspace }, sessionIds: [taskId] });
    const source = (listed.result as any).sessions[0]; assert.ok(source);
    setDataBaseDir(home.home);
    const repo = new TaskIndexRepo(join(home.home, "repair-task-index.sqlite"));
    await repo.syncTaskMeta({ meta: { taskId, traceId: source.traceId ?? `orvlet-${taskId}`, title: source.title, ...params.source, createdAt: source.createdAt, updatedAt: source.updatedAt, mode: "build", provider: "orvlet", tags: ["preserved"] } });
    await repo.updateTaskState({ ...params.source, taskId, patch: { pinned: true } });
    await repo.setChapterPin({ ...params.source, taskId, rowKey: "original", title: "Original chapter" });
    const group = await repo.createTaskGroup({ title: "Original collection" });
    await repo.setTaskGroupMembership({ ...params.source, taskId, groupId: group.id });
    let moves = 0, reads = 0;
    const disposable = () => ({ dispose() {} });
    service = createOrvletTaskServiceAdapter({ taskIndexRepo: repo,
      orvletAgentService: { moveSessionWorkspace: async ({ move }: any) => { moves++; const response = await host.call("session/moveWorkspace", move); if (response.error) throw new Error(response.error.message); return response.result; },
        listSessions: async (request: any) => { reads++; const response = await host.call("session/list", { workspace: { workspacePath: request.workspacePath, workspaceKey: request.workspacePath }, sessionIds: request.sessionIds, includeArchived: true, refreshIndex: request.refreshIndex }); if (response.error) throw new Error(response.error.message); return (response.result as any).sessions; }, disposeAll() {} } as never,
      taskIndexSyncer: { onSessionTerminalEvent: disposable, onSessionReadyEvent: disposable, ensureSessionSubscription() {}, emitWorkspaceTaskListChanged() {}, disposeAll() {} } as never,
    });
    const destinationTopic = `sessions-index/${destination}`;
    const subscription = await host.call("v4/conversation/subscribe", { topic: destinationTopic, connectionId: `repair-index-${randomUUID()}`, clientMode: "desktop-continuous" });
    assert.equal(subscription.error, undefined);
    const commit = repo.moveTaskWorkspace.bind(repo); let inject = true;
    repo.moveTaskWorkspace = async (request) => { if (inject) { inject = false; throw new Error("injected index write failure"); } return commit(request); };
    await assert.rejects(service.moveTaskWorkspace(params), /saved task moved/u);
    const original = (await repo.getTaskMeta({ ...params.source, taskId }))!;
    await repo.syncTaskMeta({ meta: { ...original, ...params.destination, tags: undefined, title: "Runtime projection" } });
    await repo.setChapterPin({ ...params.destination, taskId, rowKey: "new", title: "Destination chapter" });
    const moved = await service.moveTaskWorkspace(params);
    assert.equal(moves, 1); assert.equal(reads, 1);
    assert.ok(host.frames.some((wire) => wire.topic === destinationTopic && wire.frame?.payload?.deltas?.some((delta: any) => delta.op === "session.upserted" && delta.session?.sessionId === taskId)), "recovery refreshes the existing destination subscriber without another move or resume");
    assert.deepEqual(moved.tags, ["preserved"]);
    assert.equal(await repo.getTaskMeta({ ...params.source, taskId }), null);
    assert.equal((await repo.listTaskMetas({ ...params.destination, pinned: true }))[0]?.taskId, taskId);
    assert.equal((await repo.queryGroupedTaskViewStructure({ workspaceScopes: [params.destination] })).members.find((member) => member.taskId === taskId)?.groupId, group.id);
    assert.deepEqual((await repo.listTaskAnnotations({ ...params.destination, taskId })).chapterPins.map((pin) => pin.title).sort(), ["Destination chapter", "Original chapter"]);
    const resumed = await host.call("session/resume", { sessionId: taskId, workspace: { ...params.destination, workspaceKey: destination } });
    assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
    await host.waitForAssistantText(taskId, "Durable repair source.");
  } finally {
    service?.disposeAll(); setDataBaseDir(null);
    host.input.end(); await agent.catch(() => undefined); await model.close(); await home.cleanup();
  }
});
