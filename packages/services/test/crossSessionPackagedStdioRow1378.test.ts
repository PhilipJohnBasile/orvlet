// Run with: pnpm exec tsx --test packages/services/test/crossSessionPackagedStdioRow1378.test.ts
// Packaged stdio acceptance for specs/cross-session-messaging-v153-row-1378.md ("Packaged stdio
// acceptance run"). The packaged agent bundle (orvlet.cjs from the installed app, or the path in
// ORVLET_ROW1378_AGENT_BUNDLE) runs as a child process over stdio against this Host's production
// wiring from node.ts: createOrvletAgentService (appControl -> createAppControlHost), the task index
// repository, syncer and task service adapter. The model is scripted on 127.0.0.1 and every path
// lives in a disposable home. No Electron, window or renderer is started.
// ORVLET_ROW1378_REPORT=<file> writes the observed evidence as JSON.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import test, { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { OrvletAppControlResponse, TraceId } from "@orvlet/shared";
import { createAcpHome, type AcpHome } from "../../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { OrvletProtocolClient } from "../src/orvlet-agent/orvletProtocolClient.js";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";
import { setDataBaseDir } from "../src/paths.js";
import { createAppControlHost } from "../src/session/appControlHost.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const INSTALLED_BUNDLE = "/Applications/Orvlet.app/Contents/Resources/orvlet/orvlet.cjs";
const REPO_BUNDLE = resolve(import.meta.dirname, "../../../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const BUNDLE =
  process.env.ORVLET_ROW1378_AGENT_BUNDLE?.trim() || (existsSync(INSTALLED_BUNDLE) ? INSTALLED_BUNDLE : REPO_BUNDLE);
const skip = existsSync(BUNDLE) ? false : `the packaged agent bundle is missing: ${BUNDLE}`;

const UNTRUSTED = "Untrusted message from another Orvlet task";
const HELD = "HELD-PAYLOAD please summarize the build log";
const DENIED = "DENIED-PAYLOAD the user rejects this send";
const REFUSED = "REFUSED-PAYLOAD this must never arrive";
const ACCEPTED = "ACCEPTED-PAYLOAD run the slow step";
const SLOW_REPLY = "B handled the accepted message slowly.";
const RELEASED_REPLY = "B handled the released message.";
const ALWAYS_ASK_TOOLS = new Set(["app_message_task", "app_set_inbound_message_policy", "app_resolve_pending_message", "app_wait_task_idle"]);

type Body = Record<string, unknown>;
type Message = { role?: string; content?: unknown };
type Step = { text: string; delayMs?: number } | { toolCall: { name: string; arguments: Record<string, unknown> } };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === "string" ? part : String((part as { text?: unknown })?.text ?? ""))).join("");
  return content === undefined || content === null ? "" : JSON.stringify(content);
}
// Runtime reminders arrive as extra user messages; they are not the user's command.
const isReminder = (m: Message) => m.role === "user" && textOf(m.content).trimStart().startsWith("<system-reminder>");
const visible = (body: Body) => ((body.messages as Message[] | undefined) ?? []).filter((m) => !isReminder(m));
const lastUserText = (body: Body) => textOf([...visible(body)].reverse().find((m) => m.role === "user")?.content);

/** Scripted OpenAI-compatible chat completions on 127.0.0.1 (tool calls and slow text streams). */
async function startModel(responder: (body: Body) => Step) {
  const turnRequests: Body[] = [];
  let callId = 0;
  const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Body;
    if (!String(request.url).includes("/chat/completions")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    let step: Step = { text: "Fixture title" };
    if (offersTools) {
      turnRequests.push(body);
      step = responder(body);
    }
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "text" in step ? step.text : "" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if ("toolCall" in step) {
      callId += 1;
      send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${callId}`, type: "function", function: { name: step.toolCall.name, arguments: JSON.stringify(step.toolCall.arguments) } }] });
      send({}, "tool_calls");
    } else {
      for (const [index, character] of [...step.text].entries()) {
        if (step.delayMs) await delay(step.delayMs);
        send(index === 0 ? { role: "assistant", content: character } : { content: character });
      }
      send({}, "stop");
    }
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as { port: number }).port,
    turnRequests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

interface ToolResult { at: number; text: string; user: string }
interface HostCall { requestId?: string; sessionId: string; kind: string; startedAt: number; abortedAt?: number; abortReason?: string; settledAt?: number; response?: OrvletAppControlResponse; error?: string }
interface WireEntry { at: number; client: number; direction: "agent->host" | "host->agent"; method?: string; id?: unknown; params?: unknown; result?: unknown; error?: unknown }
interface Approval { taskId: string; toolName: string; input: unknown; reason: string; optionKinds: string[]; decision: "allow_once" | "deny" }
interface ProcessRecord { pid: number; workspacePath: string; args: string[]; spawnedAt: number; exitedAt?: number; exitCode?: number | null; signal?: string | null; terminationKind?: string }

test("packaged stdio runtime: list, hold across restart, refuse, accept, idle notification, caller cancellation, runtime loss and archived target", { skip, timeout: 420_000 }, async () => {
  const report: Record<string, unknown> = { bundle: BUNDLE, bundleSha256: createHash("sha256").update(readFileSync(BUNDLE)).digest("hex"), node: process.version, checks: [] as unknown[] };
  const check = (name: string, extra: Record<string, unknown> = {}) => {
    (report.checks as unknown[]).push({ name, ...extra });
    console.log(`ok - ${name}`);
  };
  const toolResults: ToolResult[] = [];
  const hostCalls: HostCall[] = [];
  const wire: WireEntry[] = [];
  const approvals: Approval[] = [];
  const processes = new Map<number, ProcessRecord>();
  const clientNumbers = new WeakMap<object, number>();
  let clientCount = 0;
  const clientNo = (client: object) => {
    let number = clientNumbers.get(client);
    if (number === undefined) {
      number = ++clientCount;
      clientNumbers.set(client, number);
    }
    return number;
  };

  // Passive wire tap on the Host's real protocol client: every decoded stdio message of the app
  // control route and every Host response to one of those requests. Behaviour is unchanged.
  const protocolPrototype = OrvletProtocolClient.prototype as unknown as {
    handleMessage(message: unknown): void;
    respond(id: unknown, result: unknown): Promise<void>;
    respondError(id: unknown, error: unknown): Promise<void>;
  };
  const originalHandle = protocolPrototype.handleMessage;
  const originalRespond = protocolPrototype.respond;
  const originalRespondError = protocolPrototype.respondError;
  const appControlIds = new Set<string>();
  const wireKey = (client: number, id: unknown) => `${client}:${JSON.stringify(id)}`;
  mock.method(protocolPrototype, "handleMessage", function (this: object, message: unknown) {
    const record = message as { method?: string; id?: unknown; params?: unknown };
    if (record?.method === "interaction/appControl" || record?.method === "interaction/appControlCancelled") {
      const client = clientNo(this);
      if (record.id !== undefined) appControlIds.add(wireKey(client, record.id));
      wire.push({ at: Date.now(), client, direction: "agent->host", method: record.method, ...(record.id !== undefined ? { id: record.id } : {}), params: record.params });
    }
    return originalHandle.call(this, message);
  });
  mock.method(protocolPrototype, "respond", function (this: object, id: unknown, result: unknown) {
    const client = clientNo(this);
    if (appControlIds.has(wireKey(client, id))) wire.push({ at: Date.now(), client, direction: "host->agent", id, result });
    return originalRespond.call(this, id, result);
  });
  mock.method(protocolPrototype, "respondError", function (this: object, id: unknown, error: unknown) {
    const client = clientNo(this);
    if (appControlIds.has(wireKey(client, id))) wire.push({ at: Date.now(), client, direction: "host->agent", id, error });
    return originalRespondError.call(this, id, error);
  });

  const model = await startModel((body) => {
    const messages = visible(body);
    const last = messages.at(-1) ?? {};
    const user = lastUserText(body);
    if (last.role === "tool") {
      const content = textOf(last.content);
      toolResults.push({ at: Date.now(), text: content, user });
      const command = /CMD (\S+)(?: (\S+))?/u.exec(user);
      if (command?.[1] === "send-then-wait" && /accepted into task/u.test(content)) {
        return { toolCall: { name: "app_wait_task_idle", arguments: { task_id: command[2], timeout_ms: 20_000 } } };
      }
      return { text: `Tool said: ${content.replace(/\s+/gu, " ").slice(0, 160)}` };
    }
    if (user.includes(UNTRUSTED)) {
      // B's turn for an admitted message; the accepted one streams slowly so A can wait for idle.
      return user.includes(ACCEPTED) ? { text: SLOW_REPLY, delayMs: 200 } : { text: RELEASED_REPLY };
    }
    const match = /CMD (\S+)(?: (\S+))?(?: ([\s\S]+))?/u.exec(user);
    if (!match) return { text: "Ready." };
    const [, verb, arg, rest] = match;
    switch (verb) {
      case "policy": return { toolCall: { name: "app_set_inbound_message_policy", arguments: { policy: arg } } };
      case "list": return { toolCall: { name: "app_list_tasks", arguments: {} } };
      case "send":
      case "send-then-wait": return { toolCall: { name: "app_message_task", arguments: { task_id: arg, message: rest!.trim() } } };
      case "wait": return { toolCall: { name: "app_wait_task_idle", arguments: { task_id: arg, timeout_ms: Number(rest ?? 20_000) } } };
      case "pending": return { toolCall: { name: "app_list_pending_messages", arguments: {} } };
      case "resolve": return { toolCall: { name: "app_resolve_pending_message", arguments: { message_id: rest!.trim(), from_task_id: arg, message_preview: HELD, decision: "accept" } } };
      case "pin": return { toolCall: { name: "app_update_task", arguments: { task_id: arg, pinned: true } } };
      case "poke": return { text: "Poked.", delayMs: 100 };
      default: return { text: "Unknown command." };
    }
  });

  let home: AcpHome | undefined;
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  let workspace = "";
  let otherWorkspace = "";

  async function startHost() {
    const repo = new TaskIndexRepo(join(home!.home, "tasks-index.sqlite"));
    let appControlHost: ReturnType<typeof createAppControlHost> | undefined;
    const agentService = createOrvletAgentService({
      // The fixture provider is ready (the Host's provider readiness gate is not under test).
      modelSelectionReadinessSource: {
        getView: async () => ({ revision: "1", providers: [{ providerId: "fixture", models: [{ modelId: "fixture-model" }] }] }) as never,
      },
      // node.ts: appControl: (request) => appControlHost.handle(request); observed passively here.
      appControl: async (request) => {
        const call: HostCall = { requestId: request.requestId, sessionId: request.sessionId, kind: request.operation.kind, startedAt: Date.now() };
        hostCalls.push(call);
        request.signal?.addEventListener("abort", () => {
          call.abortedAt = Date.now();
          const reason = request.signal?.reason as { message?: string } | undefined;
          call.abortReason = reason?.message ?? String(reason);
        }, { once: true });
        try {
          call.response = await appControlHost!.handle(request);
          return call.response;
        } catch (error) {
          call.error = error instanceof Error ? error.message : String(error);
          throw error;
        } finally {
          call.settledAt = Date.now();
        }
      },
      processLifecycleReporter: {
        onSpawn: (event) => processes.set(event.pid, { pid: event.pid, workspacePath: event.workspacePath, args: event.args, spawnedAt: event.startedAt }),
        onExit: (event) => {
          const record = processes.get(event.pid);
          if (record) Object.assign(record, { exitedAt: event.endedAt, exitCode: event.exitCode, signal: event.signal, terminationKind: event.terminationKind });
        },
      },
      // The packaged desktop command (resolveElectronRuntimeOrvletAgentCommand plus the desktop
      // surface), with this Node 22 runtime in place of Electron's embedded Node.
      commandResolver: (context) => ({
        command: process.execPath,
        args: [BUNDLE, "app-server", "--stdio", "--surface", "desktop"],
        storagePreparationEntry: BUNDLE,
        supportsStorageStartup: true,
        cwd: context.workspacePath,
        env: { ...home!.env, ORVLET_LOCAL_RUNTIME_DETECTION: "off", ORVLET_MANAGED_REQUIREMENTS_FILE: join(home!.home, "absent-managed.json") },
      }),
    });
    const syncer = createOrvletTaskIndexSyncer({ agentService, taskIndexRepo: repo });
    const taskService = createOrvletTaskServiceAdapter({
      orvletAgentService: agentService,
      taskIndexRepo: repo,
      taskIndexSyncer: syncer,
      completeAppControlCommand: (result) => appControlHost!.completeCommand(result),
    });
    appControlHost = createAppControlHost({
      tasks: () => taskService,
      emit: (event) => syncer.getWorkspaceEmitter({ workspacePath: event.workspacePath, ...(event.workspaceIdentity ? { workspaceIdentity: event.workspaceIdentity } : {}) }).fire(event),
    });
    syncer.ensureWorkspaceSubscription({ workspacePath: workspace });
    return {
      agentService,
      taskService,
      repo,
      async dispose() {
        syncer.disposeAll();
        appControlHost!.dispose();
        // The adapter object also carries the Host shutdown method that node.ts calls on quit.
        await (taskService as unknown as { disposeAllAndWait(): Promise<void> }).disposeAllAndWait();
        await agentService.disposeAllAndWait();
        repo.close();
      },
    };
  }

  const read = (taskId: string, workspacePath = workspace) => host!.agentService.readSession({ workspacePath, sessionId: taskId });
  async function waitFor<T>(probe: () => T | undefined | false | Promise<T | undefined | false>, what: string, timeoutMs = 60_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await delay(50);
    }
  }
  async function waitTurnEnd(taskId: string, timeoutMs = 60_000) {
    await waitFor(async () => {
      const snapshot = await read(taskId);
      return snapshot.projection.status !== "running" && snapshot.projection.status !== "waiting" && snapshot.projection.pendingPermissions.length === 0;
    }, `task ${taskId} to finish its turn`, timeoutMs);
  }
  /** Answers every approval of this task as `decide` says, until a tool result matches. */
  async function drive(taskId: string, text: string, pattern: RegExp, decide: (toolName: string) => "allow_once" | "deny" = () => "allow_once", timeoutMs = 60_000) {
    const before = toolResults.length;
    const seen = new Set<string>();
    await host!.taskService.sendPrompt({ taskId, traceId: randomUUID() as TraceId, content: text });
    const result = await waitFor(async () => {
      for (const permission of (await read(taskId)).projection.pendingPermissions) {
        if (seen.has(permission.requestId)) continue;
        seen.add(permission.requestId);
        const decision = decide(permission.toolName);
        approvals.push({ taskId, toolName: permission.toolName, input: permission.input, reason: permission.reason, optionKinds: permission.options.map((option) => option.kind), decision });
        const option = permission.options.find((candidate) => candidate.optionId === decision);
        assert.ok(option, `option ${decision} offered for ${permission.toolName}: ${JSON.stringify(permission.options)}`);
        await host!.taskService.respondPermission({ taskId, workspacePath: workspace, requestId: permission.requestId, optionId: option.optionId, response: option.response });
      }
      return toolResults.slice(before).find((entry) => pattern.test(entry.text))?.text;
    }, `a tool result matching ${pattern} in ${taskId}`, timeoutMs);
    await waitTurnEnd(taskId);
    return result;
  }
  /** A plain user turn without tools: waits until the model saw it and the turn ended. */
  async function say(taskId: string, text: string) {
    await host!.taskService.sendPrompt({ taskId, traceId: randomUUID() as TraceId, content: text });
    await waitFor(() => model.turnRequests.some((body) => lastUserText(body) === text), `the model to receive "${text}"`);
    await waitTurnEnd(taskId);
  }
  /** Allows the next idle-wait approval of this task once (the turn keeps running). */
  async function approveWait(taskId: string) {
    await waitFor(async () => {
      const permission = (await read(taskId)).projection.pendingPermissions.find((entry) => entry.toolName === "app_wait_task_idle");
      if (!permission) return false;
      const option = permission.options.find((candidate) => candidate.optionId === "allow_once")!;
      approvals.push({ taskId, toolName: permission.toolName, input: permission.input, reason: permission.reason, optionKinds: permission.options.map((entry) => entry.kind), decision: "allow_once" });
      await host!.taskService.respondPermission({ taskId, workspacePath: workspace, requestId: permission.requestId, optionId: option.optionId, response: option.response });
      return true;
    }, "the idle wait approval");
  }
  const untrustedTurns = (payload: string) => model.turnRequests.filter((body) => lastUserText(body).includes(UNTRUSTED) && lastUserText(body).includes(payload));
  const requestsMentioning = (payload: string) => model.turnRequests.filter((body) => JSON.stringify(body.messages ?? []).includes(payload));
  const appControlRequests = (kind?: string) => wire.filter((entry) => entry.method === "interaction/appControl" && (!kind || (entry.params as { operation?: { kind?: string } }).operation?.kind === kind));

  try {
    home = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
    home.home = await realpath(home.home);
    workspace = join(home.home, "messaging project");
    otherWorkspace = join(home.home, "other project");
    await mkdir(workspace, { recursive: true });
    await mkdir(otherWorkspace, { recursive: true });
    setDataBaseDir(home.home);
    report.home = home.home;
    host = await startHost();

    // A remembered generic AppControl allow rule must not let a send or wait skip the ask.
    const rules = await host.agentService.getProjectPermissionRules({ workspacePath: workspace });
    await host.agentService.updateProjectPermissionRules({
      workspacePath: workspace,
      rules: { ...rules.rules, allow: [...rules.rules.allow, { toolName: "AppControl" }, { toolName: "AppControl", ruleContent: "tasks" }] },
      expectedDigest: rules.digest,
    });

    // As app_start_task: a new task whose first prompt follows at once persists with that prompt.
    const taskB = (await host.taskService.createTask({ workspacePath: workspace, mode: "build", deferPersistenceUntilFirstPrompt: true })).taskId;
    await say(taskB, "Task B: wait for messages.");
    const policyHold = await drive(taskB, "CMD policy hold", /policy is now hold/u);
    check("Task B sets its inbound policy to hold through an approved app-control call", { taskB, policyHold });

    const taskA = (await host.taskService.createTask({ workspacePath: workspace, mode: "build", deferPersistenceUntilFirstPrompt: true })).taskId;
    await say(taskA, "Task A: the sender.");
    const taskC = (await host.taskService.createTask({ workspacePath: otherWorkspace, mode: "build" })).taskId;
    assert.notEqual(taskA, taskB);
    const listing = await drive(taskA, "CMD list", new RegExp(taskB, "u"));
    const listCall = hostCalls.filter((call) => call.kind === "list_tasks" && call.sessionId === taskA).at(-1);
    const tasks = (listCall?.response as { tasks?: Array<{ taskId: string; current: boolean }> } | undefined)?.tasks ?? [];
    assert.ok(tasks.some((task) => task.taskId === taskB && !task.current), `B listed as another task: ${listing}`);
    assert.ok(tasks.every((task) => task.taskId !== taskA || task.current), "A is marked as the requesting task");
    assert.ok(tasks.every((task) => task.taskId !== taskC) && !listing.includes(taskC), "the other project's task is not listed");
    assert.match(listing, new RegExp(`- ${taskB}:`, "u"), "the model sees B in the listing");
    check("Task A lists the other live task of its project only", { taskA, taskC, listed: tasks, listing });

    const foreign = await drive(taskA, `CMD send ${taskC} cross-project probe`, /No live task|held|accepted|refuses/u);
    assert.match(foreign, /No live task/u);
    const self = await drive(taskA, `CMD send ${taskA} self probe`, /No live task|held|accepted|refuses/u);
    assert.match(self, /No live task/u);
    check("A message to another project's task or to the sender itself is refused by the owning Host", { foreign, self });

    const denied = await drive(taskA, `CMD send ${taskB} ${DENIED}`, /doesn't want to proceed/u, () => "deny");
    assert.equal(appControlRequests("message_task").filter((entry) => JSON.stringify(entry.params).includes(DENIED)).length, 0, "a denied send never reaches the Host");
    assert.equal(requestsMentioning(DENIED).filter((body) => lastUserText(body).includes(UNTRUSTED)).length, 0);
    assert.deepEqual(await host.taskService.listPendingCrossSessionMessages({ taskId: taskB, workspacePath: workspace, limit: 50 }), []);
    check("A denied send is not dispatched and leaves B unchanged", { denied: denied.slice(0, 120) });

    const bBeforeHold = await read(taskB);
    const held = await drive(taskA, `CMD send ${taskB} ${HELD}`, /held for approval|refuses|accepted/u);
    assert.match(held, /held for approval/u);
    assert.equal(untrustedTurns(HELD).length, 0, "the held message is not B's model input");
    // B runs no turn at all while the message is held, and its conversation never carries it.
    const bAfterHold = await read(taskB);
    assert.equal(bAfterHold.projection.turnCount, bBeforeHold.projection.turnCount, "B ran no turn for the held message");
    assert.equal(bAfterHold.messages.length, bBeforeHold.messages.length, "B's conversation is unchanged");
    assert.ok(!JSON.stringify(bAfterHold.messages).includes(HELD), "the held payload is not in B's conversation");
    const heldInbox = await host.taskService.listPendingCrossSessionMessages({ taskId: taskB, workspacePath: workspace, limit: 50 });
    assert.equal(heldInbox.length, 1, `one pending message in B's inbox: ${JSON.stringify(heldInbox)}`);
    assert.ok(JSON.stringify(heldInbox).includes(HELD), "the pending entry carries the held payload");
    check("A message to a hold-policy task is held in B's inbox; B runs no turn and its conversation stays unchanged", {
      held,
      bTurnCount: bAfterHold.projection.turnCount,
      bMessages: bAfterHold.messages.length,
    });

    // Restart the Host and the packaged runtime; the held message must persist.
    const pidsBefore = [...processes.keys()];
    await host.dispose();
    host = undefined;
    for (const pid of pidsBefore) await waitFor(() => processes.get(pid)?.exitedAt !== undefined, `runtime ${pid} to exit at restart`, 15_000);
    host = await startHost();
    await host.taskService.resumeTask({ taskId: taskB, workspacePath: workspace });
    await host.taskService.resumeTask({ taskId: taskA, workspacePath: workspace });
    const pending = await drive(taskB, "CMD pending", /HELD-PAYLOAD|held task message/u);
    const messageId = /Untrusted task message (\S+) from /u.exec(pending)?.[1] ?? /"messageId":"([^"]+)"/u.exec(pending)?.[1];
    assert.ok(pending.includes(HELD), "held message listed after restart");
    assert.ok(messageId, `message id in ${pending.slice(0, 300)}`);
    check("The held message survives a Host and runtime restart and is listed in B's inbox", { restartedPids: pidsBefore, messageId });

    await drive(taskB, `CMD resolve ${taskA} ${messageId}`, /admitted|refused|changed/u);
    await waitFor(() => untrustedTurns(HELD).length > 0, "the held message reaches B's model");
    await waitFor(async () => (await read(taskB)).projection.status === "idle" && model.turnRequests.some((body) => lastUserText(body).includes(UNTRUSTED)), "B's released turn");
    await waitTurnEnd(taskB);
    assert.deepEqual(await host.taskService.listPendingCrossSessionMessages({ taskId: taskB, workspacePath: workspace, limit: 50 }), []);
    check("Accepting the held message admits it to B's input with the untrusted marker");

    await drive(taskB, "CMD policy refuse", /policy is now refuse/u);
    const refused = await drive(taskA, `CMD send ${taskB} ${REFUSED}`, /refuses|held|accepted/u);
    assert.match(refused, /refuses messages/u);
    assert.equal(requestsMentioning(REFUSED).filter((body) => lastUserText(body).includes(UNTRUSTED)).length, 0);
    check("A refuse-policy task rejects the message and nothing reaches its model", { refused });

    const timeout = await drive(taskA, `CMD wait ${taskB} 2000`, /idle input boundary/u);
    assert.match(timeout, /did not reach an idle input boundary/u);
    check("Waiting on an already idle task times out instead of reporting a stale snapshot as a transition", { timeout });

    await drive(taskB, "CMD policy accept", /policy is now accept/u);
    const idle = await drive(taskA, `CMD send-then-wait ${taskB} ${ACCEPTED}`, /reached an idle input boundary|did not reach/u, undefined, 90_000);
    assert.match(idle, /reached an idle input boundary/u);
    assert.ok(untrustedTurns(ACCEPTED).length > 0, "accepted message reached B");
    const idleWire = appControlRequests("wait_task_idle").at(-1)!;
    const idleResponse = wire.find((entry) => entry.direction === "host->agent" && entry.client === idleWire.client && JSON.stringify(entry.id) === JSON.stringify(idleWire.id));
    assert.equal((idleResponse?.result as { taskIdle?: boolean } | undefined)?.taskIdle, true, "the Host answered the wait with an observed idle transition");
    await waitTurnEnd(taskB);
    check("An accept-policy task runs the message as untrusted input and A is told when B goes idle", { idle });

    // Positive control: the remembered AppControl(tasks) rule is loaded. In Ask before changes, a
    // tasks-group tool that is not always-ask (app_update_task) runs without a prompt.
    const pinApprovalsBefore = approvals.filter((entry) => entry.toolName === "app_update_task").length;
    const pinned = await drive(taskA, `CMD pin ${taskA}`, /pinned|already matched|No task/u);
    assert.match(pinned, new RegExp(`Task ${taskA}: pinned`, "u"));
    assert.equal(approvals.filter((entry) => entry.toolName === "app_update_task").length, pinApprovalsBefore, "the remembered rule skipped the prompt");
    assert.ok(hostCalls.some((call) => call.kind === "update_task" && call.sessionId === taskA && call.response?.ok === true), "the pin reached the Host");
    check("Positive control: the remembered AppControl(tasks) rule lets a tasks-group tool that is not always-ask run without a prompt", { pinned });

    const asked = approvals.filter((entry) => ALWAYS_ASK_TOOLS.has(entry.toolName));
    const sends = asked.filter((entry) => entry.toolName === "app_message_task");
    assert.ok(sends.length >= 6, `every send asked: ${JSON.stringify(sends)}`);
    for (const entry of sends) {
      const input = entry.input as { task_id?: string; message?: string };
      assert.ok(typeof input.task_id === "string" && typeof input.message === "string" && input.message.length > 0, `send approval shows target and message: ${JSON.stringify(entry)}`);
    }
    assert.ok(sends.some((entry) => (entry.input as { message?: string }).message === ACCEPTED && (entry.input as { task_id?: string }).task_id === taskB));
    for (const entry of asked) assert.deepEqual([...new Set(entry.optionKinds)].sort(), ["allow_once", "deny"], `no remembered choice: ${JSON.stringify(entry)}`);
    check("Every send, policy change, resolution and idle wait asked despite a remembered AppControl allow rule; no always choice", { approvals: asked.length });

    // Denied idle wait: no Host wait is dispatched.
    const waitsBefore = appControlRequests("wait_task_idle").length;
    await drive(taskA, `CMD wait ${taskB} 20000`, /doesn't want to proceed/u, () => "deny");
    assert.equal(appControlRequests("wait_task_idle").length, waitsBefore, "a denied wait never reaches the Host");
    check("A denied idle wait is not dispatched");

    // Caller cancellation: A stops its own turn during a 20 s idle wait on an idle B.
    const bTurnsBefore = model.turnRequests.filter((body) => lastUserText(body).includes(UNTRUSTED)).length;
    const bBefore = await read(taskB);
    const bMessagesBefore = bBefore.messages.length;
    const bTurnCountBefore = bBefore.projection.turnCount;
    const resultsBefore = toolResults.length;
    await host.taskService.sendPrompt({ taskId: taskA, traceId: randomUUID() as TraceId, content: `CMD wait ${taskB} 20000` });
    await approveWait(taskA);
    const waitRequest = await waitFor(() => appControlRequests("wait_task_idle").length > waitsBefore && appControlRequests("wait_task_idle").at(-1), "the wait request on the wire");
    const waitParams = waitRequest.params as { requestId: string; sessionId: string; workspace: unknown };
    const waitCall = await waitFor(() => hostCalls.find((call) => call.requestId === waitParams.requestId), "the Host wait");
    await delay(2_000);
    assert.equal(waitCall.settledAt, undefined, "the wait is still pending before the stop");
    const stopAt = Date.now();
    await host.taskService.stopGeneration({ taskId: taskA, workspacePath: workspace });
    const cancellation = await waitFor(() => wire.find((entry) => entry.method === "interaction/appControlCancelled" && (entry.params as { requestId?: string }).requestId === waitParams.requestId), "the cancellation notification", 10_000);
    assert.deepEqual(cancellation.params, { requestId: waitParams.requestId, sessionId: taskA, workspace: waitParams.workspace }, "the notification names the exact workspace, session and request");
    assert.equal(cancellation.client, waitRequest.client, "the cancellation arrives on the same protocol client");
    await waitFor(() => waitCall.abortedAt !== undefined, "the Host waiter abort", 5_000);
    assert.equal(waitCall.abortReason, "App control idle wait cancelled", "aborted by the caller's cancellation, not by client invalidation");
    await waitTurnEnd(taskA, 10_000);
    const stopMs = Date.now() - stopAt;
    assert.ok(stopMs < 10_000, `stop took ${stopMs} ms`);
    await delay(21_000);
    const lateResponses = wire.filter((entry) => entry.direction === "host->agent" && entry.client === waitRequest.client && JSON.stringify(entry.id) === JSON.stringify(waitRequest.id));
    assert.deepEqual(lateResponses, [], "a cancelled wait sends no late response");
    assert.equal(wire.filter((entry) => entry.method === "interaction/appControlCancelled" && (entry.params as { requestId?: string }).requestId === waitParams.requestId).length, 1, "one cancellation, no retry");
    assert.equal(appControlRequests("wait_task_idle").length, waitsBefore + 1, "the wait is not retried");
    const late = toolResults.slice(resultsBefore).map((entry) => entry.text);
    assert.ok(!late.some((entry) => /reached an idle input boundary/u.test(entry)), `no idle success after the stop: ${JSON.stringify(late)}`);
    assert.equal(model.turnRequests.filter((body) => lastUserText(body).includes(UNTRUSTED)).length, bTurnsBefore, "B gets no input");
    const bAfter = await read(taskB);
    assert.equal(bAfter.messages.length, bMessagesBefore, "B's conversation is unchanged");
    assert.equal(bAfter.projection.turnCount, bTurnCountBefore, "B ran no turn");
    assert.equal(bAfter.projection.status, "idle");
    // A later real idle transition of B cannot revive the settled wait.
    await say(taskB, "CMD poke");
    await delay(1_000);
    assert.deepEqual(wire.filter((entry) => entry.direction === "host->agent" && entry.client === waitRequest.client && JSON.stringify(entry.id) === JSON.stringify(waitRequest.id)), []);
    assert.ok(!toolResults.slice(resultsBefore).some((entry) => /reached an idle input boundary/u.test(entry.text)));
    check("Stopping the caller during an idle wait sends one exact cancellation, aborts only that Host waiter, sends no late response and leaves B unchanged", {
      requestId: waitParams.requestId,
      cancellationLatencyMs: cancellation.at - stopAt,
      hostAbortLatencyMs: waitCall.abortedAt! - stopAt,
      stopMs,
      lateToolResults: late,
    });

    // Route loss during a wait: the packaged runtime of this workspace dies. The Host releases the
    // waiter at once (client invalidation or owner route loss), never answers it later on the dead
    // client and never touches B.
    const runtime = [...processes.values()].find((record) => record.workspacePath === workspace && record.exitedAt === undefined);
    assert.ok(runtime, "the workspace runtime is running");
    const resultsBeforeLoss = toolResults.length;
    const waitsBeforeLoss = appControlRequests("wait_task_idle").length;
    await host.taskService.sendPrompt({ taskId: taskA, traceId: randomUUID() as TraceId, content: `CMD wait ${taskB} 20000` });
    await approveWait(taskA);
    const lossWait = await waitFor(() => appControlRequests("wait_task_idle").length > waitsBeforeLoss && appControlRequests("wait_task_idle").at(-1), "the route-loss wait request on the wire");
    const lossCall = await waitFor(() => hostCalls.find((call) => call.requestId === (lossWait.params as { requestId: string }).requestId), "the route-loss Host wait");
    await delay(1_000);
    assert.equal(lossCall.settledAt, undefined, "the wait is pending before the runtime dies");
    const killedAt = Date.now();
    process.kill(runtime.pid, "SIGKILL");
    await waitFor(() => processes.get(runtime.pid)?.exitedAt !== undefined, "the killed runtime's exit", 10_000);
    await waitFor(() => lossCall.settledAt !== undefined, "the Host waiter to settle after route loss", 10_000);
    const lossSettleMs = lossCall.settledAt! - killedAt;
    assert.ok(lossSettleMs < 10_000, `released at once, not by the 20 s bound (${lossSettleMs} ms)`);
    assert.ok(
      lossCall.abortReason === "App control client invalidated" || /no longer available/u.test(lossCall.response?.message ?? ""),
      `released by client invalidation or route loss: ${JSON.stringify(lossCall)}`,
    );
    await delay(1_000);
    assert.deepEqual(wire.filter((entry) => entry.direction === "host->agent" && entry.client === lossWait.client && JSON.stringify(entry.id) === JSON.stringify(lossWait.id)), [], "no answer on the dead client");
    assert.ok(!toolResults.slice(resultsBeforeLoss).some((entry) => /reached an idle input boundary/u.test(entry.text)));
    assert.equal(model.turnRequests.filter((body) => lastUserText(body).includes(UNTRUSTED)).length, bTurnsBefore, "B gets no input");
    assert.deepEqual(
      (await host.taskService.listTasks({ workspacePath: workspace })).filter((task) => task.taskId === taskB).map((task) => task.taskId),
      [taskB],
      "B stays a live task",
    );
    await host.taskService.resumeTask({ taskId: taskA, workspacePath: workspace });
    await host.taskService.resumeTask({ taskId: taskB, workspacePath: workspace });
    await waitTurnEnd(taskA);
    check("Losing the workspace runtime during an idle wait releases the Host waiter at once without a late answer or a change to B", {
      killedPid: runtime.pid,
      lossSettleMs,
      abortReason: lossCall.abortReason ?? null,
      response: lossCall.response?.message ?? null,
    });

    // Target removal during a wait: archiving B is an authoritative owner event, reported as such
    // well before the 20 s bound; an archived task then cannot receive messages.
    const resultsBeforeArchive = toolResults.length;
    const waitsBeforeArchive = appControlRequests("wait_task_idle").length;
    await host.taskService.sendPrompt({ taskId: taskA, traceId: randomUUID() as TraceId, content: `CMD wait ${taskB} 20000` });
    await approveWait(taskA);
    const archiveWait = await waitFor(() => appControlRequests("wait_task_idle").length > waitsBeforeArchive && appControlRequests("wait_task_idle").at(-1), "the second wait request on the wire");
    const archiveCall = await waitFor(() => hostCalls.find((call) => call.requestId === (archiveWait.params as { requestId: string }).requestId), "the second Host wait");
    await delay(1_000);
    assert.equal(archiveCall.settledAt, undefined, "the wait is pending before the archive");
    const archivedAt = Date.now();
    await host.taskService.archiveTask({ taskId: taskB, workspacePath: workspace });
    const stale = await waitFor(() => toolResults.slice(resultsBeforeArchive).find((entry) => /no longer available|idle input boundary/u.test(entry.text))?.text, "the wait result after the archive", 15_000);
    const staleMs = Date.now() - archivedAt;
    assert.match(stale, /changed workspace or is no longer available/u);
    assert.ok(staleMs < 10_000, `reported from the owner event, not the timeout (${staleMs} ms)`);
    assert.equal(archiveCall.abortedAt, undefined, "an archive is not a caller cancellation");
    await waitTurnEnd(taskA);
    const afterArchive = await drive(taskA, `CMD send ${taskB} after the archive`, /No live task|held|accepted|refuses/u);
    assert.match(afterArchive, /No live task/u);
    check("Archiving the target during an idle wait reports it as no longer available, and an archived task cannot receive messages", { stale, staleMs, afterArchive });
    report.passed = true;
  } finally {
    const pids = [...processes.keys()];
    if (host) await host.dispose().catch((error: unknown) => { report.disposeError = String(error); });
    setDataBaseDir(null);
    mock.restoreAll();
    await model.close();
    // Every runtime this test started must be gone.
    const alive: number[] = [];
    for (const pid of pids) {
      try {
        process.kill(pid, 0);
        alive.push(pid);
        process.kill(pid, "SIGKILL");
      } catch {
        // ESRCH: exited.
      }
    }
    report.processes = [...processes.values()];
    report.aliveAfterDispose = alive;
    report.approvals = approvals;
    report.hostCalls = hostCalls.map(({ response, ...call }) => ({ ...call, ok: response?.ok, message: response?.message?.slice(0, 160) }));
    report.wire = wire.map((entry) => ({ ...entry, params: entry.method === "interaction/appControl" ? { ...(entry.params as Record<string, unknown>), workspace: undefined } : entry.params, result: entry.result === undefined ? undefined : JSON.stringify(entry.result).slice(0, 200) }));
    report.toolResults = toolResults.map((entry) => entry.text.replace(/\s+/gu, " ").slice(0, 200));
    report.modelTurnRequests = model.turnRequests.length;
    report.limitations = "Packaged agent bundle on this Mac's Node 22 over stdio with the Host's production wiring in this test process. No Electron window, renderer UI, remote owner or real model; the model is scripted on 127.0.0.1.";
    const reportFile = process.env.ORVLET_ROW1378_REPORT?.trim();
    if (reportFile) await writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`);
    if (home) await home.cleanup();
    assert.deepEqual(alive, [], "no runtime outlives the Host");
  }
});
