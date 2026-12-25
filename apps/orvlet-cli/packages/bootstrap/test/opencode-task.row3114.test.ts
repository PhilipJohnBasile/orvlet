import { V4CommandExecutor } from "../src/orvlet-protocol-v4/commands/executor.ts";
import { randomUUID } from "node:crypto";
// Actual app turn -> provider port -> Host gateway -> loopback HTTP/SSE; no upstream agent/model process.
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { buildRemoteWorkspaceIdentity } from "@orvlet/shared";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { SessionEventType, type PermissionBrokerRequest, type PermissionBrokerResult, type SessionEvent, type SessionId } from "@orvlet/contracts";
import { type OpenCodeTaskCommand } from "@orvlet/shared/opencode-server";
import { createOpenCodeTaskGateway } from "../../../../../packages/services/src/external-agents/opencodeTaskGateway.ts";
import { resolveExternalAgentForApp } from "../src/app/external-agent-binding.ts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome } from "./acp-harness.ts";
import type { OrvletApp } from "../src/app/types.ts";

type Scenario = "approve" | "question" | "hold" | "disconnect" | "error" | "plain" | "no-plan";
async function fixture(line: "1" | "2", version = line === "1" ? "1.14.19" : "2.2.5", scenario: Scenario = "approve") {
  const calls: Array<{ path: string; method: string; body: any; auth?: string; directory: string | null }> = [];
  let stream: ServerResponse | undefined;
  let session: any;
  let writes = 0;
  let promptID = "";
  let pendingPrompt: (() => void) | undefined;
  const prompted = new Promise<void>(resolve => { pendingPrompt = resolve; });
  let pendingInterrupt: (() => void) | undefined;
  const interrupted = new Promise<void>(resolve => { pendingInterrupt = resolve; });
  const emit = (type: string, data: Record<string, unknown>, directory?: string) => stream?.write(`data: ${JSON.stringify(line === "1" ? { type, properties: data } : { id: `evt_${calls.length}`, type, location: { directory: directory ?? session?.location?.directory }, data })}\n\n`);
  const complete = () => emit(line === "1" ? "session.idle" : "session.execution.succeeded", { sessionID: "ses_fixture" });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url!, "http://localhost");
      const buffers: Buffer[] = []; for await (const data of request) buffers.push(Buffer.from(data));
      const body = JSON.parse(Buffer.concat(buffers).toString() || "null");
      calls.push({ path: url.pathname, method: request.method!, body, auth: request.headers.authorization, directory: url.searchParams.get("directory") });
      const send = (value: unknown, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(status === 204 ? undefined : JSON.stringify(value)); };
      if (request.headers.authorization !== `Basic ${Buffer.from("opencode:synthetic-password").toString("base64")}`) return send({}, 401);
      const path = url.pathname;
      if (path === "/global/health") return send(line === "1" ? { healthy: true, version } : {}, line === "1" ? 200 : 404);
      if (path === "/api/health") return send({ healthy: true, version });
      const catalog: Record<string, unknown> = line === "1" ? {
        "/config/providers": { providers: [{ id: "p", models: { m: { name: "Fixture" } } }] }, "/command": [], "/skill": [], "/agent": [{ name: "plan", mode: "primary" }, { name: "build", mode: "primary" }],
      } : { "/api/provider": [{ id: "p", name: "Provider" }], "/api/model": [{ providerID: "p", id: "m", name: "Fixture" }], "/api/command": [], "/api/skill": [], "/api/agent": [{ id: "plan", name: "Plan", mode: "primary" }, { id: "build", name: "Build", mode: "primary" }] };
      if (scenario === "no-plan") {
        if (path === "/agent") catalog[path] = [{ name: "build", mode: "primary" }];
        if (path === "/api/agent") catalog[path] = [{ id: "build", name: "Build", mode: "primary" }];
      }
      if (Object.hasOwn(catalog, path)) return send(line === "1" ? catalog[path] : { location: { directory: "/catalog" }, data: catalog[path] });
      if (path === (line === "1" ? "/event" : "/api/event")) {
        response.writeHead(200, { "content-type": "text/event-stream" }); stream = response;
        emit("server.connected", {}); return;
      }
      if (path === "/session/status") return send({});
      if (path === "/api/session/active") return send({ data: {} });
      const root = line === "1" ? "/session" : "/api/session";
      if (path === root && request.method === "POST") {
        session = line === "1" ? { id: "ses_fixture", directory: url.searchParams.get("directory"), permission: body.permission } : { id: "ses_fixture", location: body.location, permissions: body.permissions, agent: body.agent, model: body.model };
        return send(line === "1" ? session : { data: session });
      }
      if (path === `${root}/ses_fixture` && request.method === "GET") return send(line === "1" ? session : { data: session });
      if (path.endsWith("/agent") || path.endsWith("/model")) return send(undefined, 204);
      if (path.endsWith("/prompt") || path.endsWith("/prompt_async")) {
        if (scenario === "error") return send({ message: "private response must not leak" }, 500);
        promptID = body.messageID ?? body.id;
        send(line === "1" ? undefined : { data: { id: promptID } }, line === "1" ? 204 : 200);
        pendingPrompt?.();
        if (scenario === "disconnect") { stream?.end(); return; }
        // Stale native target and an earlier prompt cannot update or complete this task.
        emit(line === "1" ? "session.idle" : "session.execution.succeeded", { sessionID: "ses_other" });
        emit(line === "1" ? "session.idle" : "session.execution.succeeded", { sessionID: "ses_fixture" });
        if (line === "1") emit("message.updated", { info: { id: "msg_assistant", sessionID: "ses_fixture", parentID: promptID, role: "assistant" } });
        else { emit("session.inbox.delivered", { sessionID: "ses_fixture", inboxID: promptID }); emit("session.step.started", { sessionID: "ses_fixture", assistantMessageID: "msg_assistant" }); }
        emit(line === "1" ? "message.part.delta" : "session.text.delta", { sessionID: "ses_fixture", messageID: "msg_old", partID: "part_old", field: "text", assistantMessageID: "msg_old", ordinal: 0, delta: "STALE" });
        if (line === "1") {
          emit("message.part.updated", { part: { id: "part_reason", type: "reasoning", text: "", sessionID: "ses_fixture", messageID: "msg_assistant" } });
          emit("message.part.updated", { part: { id: "part_text", type: "text", text: "", sessionID: "ses_fixture", messageID: "msg_assistant" } });
          emit("message.part.delta", { sessionID: "ses_fixture", messageID: "msg_assistant", partID: "part_reason", field: "text", delta: "Thinking over HTTP." });
        }
        emit(line === "1" ? "message.part.delta" : "session.text.delta", { sessionID: "ses_fixture", messageID: "msg_assistant", partID: "part_text", field: "text", assistantMessageID: "msg_assistant", ordinal: 0, delta: "Hello over HTTP." });
        if (line === "1") {
          emit("message.part.updated", { part: { id: "part_reason", type: "reasoning", text: "Thinking over HTTP.", sessionID: "ses_fixture", messageID: "msg_assistant" } });
          emit("message.part.updated", { part: { id: "part_text", type: "text", text: "Hello over HTTP.", sessionID: "ses_fixture", messageID: "msg_assistant" } });
        }
        if (scenario === "hold") return;
        if (scenario === "question") {
          emit(line === "1" ? "question.asked" : "form.created", line === "1" ? { id: "que_1", sessionID: "ses_fixture", questions: [{ question: "Which color?", header: "Color", options: [{ label: "Blue", description: "Blue option" }], custom: false }] } : { form: { id: "frm_1", sessionID: "ses_fixture", title: "Which color?", fields: [{ key: "color", type: "string", required: true, options: [{ value: "blue", label: "Blue" }] }] } });
          return;
        }
        if (scenario === "plain") { complete(); return; }
        emit("permission.asked", { id: "per_1", sessionID: "ses_fixture", permission: "edit", action: "edit", patterns: ["forbidden.txt"], resources: ["forbidden.txt"] });
        return;
      }
      if (path.includes("/permission/") && path.endsWith("/reply")) {
        if ((body.reply ?? body.decision) === "once") writes++;
        send(true, line === "1" ? 200 : 204); complete(); return;
      }
      if (path.includes("/question/") || path.includes("/form/")) { send(true, line === "1" ? 200 : 204); complete(); return; }
      if (path.endsWith("/abort") || path.endsWith("/interrupt")) { pendingInterrupt?.(); send(line === "1" ? true : { interrupted: true }); stream?.end(); return; }
      send({}, 404);
    })().catch(error => { response.writeHead(500); response.end(String(error)); });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, calls, prompted, interrupted, emit, get writes() { return writes; }, async close() { stream?.end(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

async function harness(line: "1" | "2", scenario: Scenario = "approve", version?: string) {
  const server = await fixture(line, version, scenario);
  const home = await createAcpHome(1);
  const configPath = join(home.home, ".orvlet", "cli", "external-agents.json");
  const { openCodeServerCredentialKey } = await import("@orvlet/shared/opencode-server");
  await writeFile(configPath, JSON.stringify({ version: 1, agents: [], opencodeServers: { opencode: { url: server.url, credentialRef: openCodeServerCredentialKey("opencode", server.url) } } }));
  const gateway = createOpenCodeTaskGateway({ env: home.env, credentials: { load: async () => "synthetic-password", loadStored: async () => "synthetic-password" } });
  const owner = {};
  const provider = await startProcessProviderRegistryRuntime(home.env);
  const store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  const permissions: PermissionBrokerRequest[] = [];
  const events: SessionEvent[] = [];
  let decision: PermissionBrokerResult = { decision: "deny", reason: "Denied" };
  const commands: OpenCodeTaskCommand[] = [];
  const apps: OrvletApp[] = [];
  const identity = buildRemoteWorkspaceIdentity(home.workspace, { kind: "ssh", host: "fixture.invalid", username: "test" });
  async function app(sessionId?: SessionId, workspaceIdentity = identity, select = true) {
    let created: OrvletApp;
    const transport = { async request(command: OpenCodeTaskCommand, signal?: AbortSignal) {
      commands.push(structuredClone(command));
      const response = gateway.request(owner, { sessionId: String(created.sessionId), workspace: { workspacePath: home.workspace, workspaceIdentity, workspaceKey: workspaceIdentity, remoteSessionId: "remote-session-fixture" }, command });
      if (!signal) return response;
      signal.throwIfAborted();
      return Promise.race([response, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true }))]);
    } };
    created = await createOrvletApp({ env: home.env, version: "test", sessionStore: store, providerRegistry: provider.runtime.registryService, permissionBroker: { async requestPermission(r) { permissions.push(r); return decision; } }, openCodeTaskTransport: transport, ...(sessionId ? { sessionId, resume: true } : { externalAgent: { agentId: "opencode", useWorktree: false } }), runtimeConfig: { mode: "plan", modelStreaming: "on", workingDirectory: home.workspace, workspacePath: home.workspace, workspaceIdentity } });
    created.runtime.subscribeEvents({ onSessionEvent: event => { events.push(event); } }); apps.push(created);
    await created.setMode("plan");
    const executor = new V4CommandExecutor({ getRecord: id => id === created.sessionId ? { app: created, traceContext: {} as any, workspace: { workspacePath: home.workspace }, persistence: "deferred" } : undefined });
    const command = (type: "discoverExternalAgentOptions" | "setExternalAgentOption", payload: Record<string, unknown>) => executor.execute({ commandId: randomUUID(), clientId: "synthetic", sessionId: created.sessionId, type, payload, issuedAt: Date.now() });
    // Public commands discover before any prompt/session mutation, then persist a reported selection.
    if (!sessionId && select) {
      await command("discoverExternalAgentOptions", { agentId: "opencode" });
      await command("setExternalAgentOption", { agentId: "opencode", optionId: "model", value: JSON.stringify(["p", "m"]) });
    }
    return created;
  }
  return { server, home, identity, configPath, gateway, owner, app, events, permissions, commands, store, setDecision(value: PermissionBrokerResult) { decision = value; }, async close() { for (const app of apps) await app.close(); gateway.closeOwner(owner); store.close(); provider.dispose(); await server.close(); await home.cleanup(); } };
}

for (const line of ["1", "2"] as const) {
  test(`OpenCode ${line}.x production task: Plan, selected model, durable session, denial and frozen resume`, { timeout: 60_000 }, async () => {
    const h = await harness(line);
    try {
      const app = await h.app();
      const result = await app.submitPrompt({ text: "Please inspect this" });
      assert.equal(result.response, "Hello over HTTP.");
      if (line === "1") assert.equal(h.events.filter(e => e.type === SessionEventType.ModelStreaming && (e.payload as any).kind === "reasoning_delta").map(e => (e.payload as any).delta).join(""), "Thinking over HTTP.");
      assert.equal(h.server.writes, 0, "denial cannot perform the forbidden protocol-server write");
      assert.equal(h.permissions.length, 1); assert.equal(h.permissions[0]!.optionsPolicy, "no-always-allow");
      const prepared = h.commands.find(c => c.op === "prepare"); assert.equal(prepared?.op === "prepare" && prepared.agent, "plan");
      const native = app.externalAgent!.binding().openCodeTarget!;
      assert.equal(native.workspaceKey, h.identity); assert.equal(native.remoteSessionId, "remote-session-fixture");
      const entries = await h.store.sessionEntries!({ sessionID: app.sessionId, type: "external_agent" });
      assert.deepEqual((entries.at(-1)!.data as any).openCodeTarget, native);
      assert.ok(h.events.some(e => e.type === SessionEventType.PermissionRequested));
      const prompt = h.server.calls.find(c => c.path.endsWith(line === "1" ? "/prompt_async" : "/prompt"))!;
      const create = h.server.calls.find(c => c.method === "POST" && c.path === (line === "1" ? "/session" : "/api/session"))!;
      assert.deepEqual(line === "1" ? prompt.body.model : create.body.model, { providerID: "p", modelID: "m" });
      assert.equal(line === "1" ? prompt.body.agent : create.body.agent, "plan");
      assert.equal(prompt.directory, h.home.workspace);
      assert.ok(h.server.calls.every(c => c.auth?.startsWith("Basic ")));
      assert.ok(!JSON.stringify(h.commands).includes("synthetic-password"));
      await app.close();
      const resumed = await h.app(app.sessionId);
      h.setDecision({ decision: "allow" });
      await resumed.submitPrompt({ text: "Continue" });
      assert.equal(resumed.externalAgent!.binding().openCodeTarget?.sessionID, native.sessionID);
      assert.equal(h.server.calls.filter(c => c.method === "POST" && c.path === (line === "1" ? "/session" : "/api/session")).length, 1);
      assert.equal(h.server.writes, 1);
      const crossScope = await h.app(app.sessionId, buildRemoteWorkspaceIdentity(h.home.workspace, { kind: "ssh", host: "different.invalid", username: "test" }));
      await assert.rejects(crossScope.submitPrompt({ text: "must not send" }), e => /target changed/u.test(String((e as Error).cause)));
    } finally { await h.close(); }
  });
  test(`OpenCode ${line}.x missing Plan agent refuses before any session or prompt mutation`, { timeout: 60_000 }, async () => {
    const h = await harness(line, "no-plan");
    try { const app = await h.app(); await assert.rejects(app.submitPrompt({ text: "Plan" }), e => /not declared/u.test(String((e as Error).cause))); assert.ok(!h.server.calls.some(c => c.method === "POST")); } finally { await h.close(); }
  });
  test(`OpenCode ${line}.x failed native identity persistence prevents prompt admission`, { timeout: 60_000 }, async () => {
    const h = await harness(line, "plain");
    const save = h.store.saveSessionEntry.bind(h.store);
    try {
      const app = await h.app();
      h.store.saveSessionEntry = async entry => { if (entry.type === "external_agent" && (entry.data as any)?.openCodeTarget) throw new Error("synthetic native binding save failure"); return save(entry); };
      await assert.rejects(app.submitPrompt({ text: "Do not send" }), e => /could not be saved/u.test(String((e as Error).cause)));
      assert.ok(!h.server.calls.some(c => c.path.endsWith("/prompt") || c.path.endsWith("/prompt_async")));
    } finally { h.store.saveSessionEntry = save; await h.close(); }
  });
  test(`OpenCode ${line}.x questions use the production permission broker and exact answer route`, { timeout: 60_000 }, async () => {
    const h = await harness(line, "question");
    try {
      h.setDecision({ decision: "modify", modifiedInput: { action: "accept", content: line === "1" ? { q0: "Blue" } : { color: "blue" } } });
      const app = await h.app(); await app.submitPrompt({ text: "Ask" });
      assert.equal(h.permissions[0]!.toolName, "McpElicitation");
      const reply = h.server.calls.find(c => c.path.endsWith(line === "1" ? "/question/que_1/reply" : "/form/frm_1/reply"));
      assert.deepEqual(reply?.body, line === "1" ? { answers: [["Blue"]] } : { answer: { color: "blue" } });
    } finally { await h.close(); }
  });
  test(`OpenCode ${line}.x cancellation interrupts only its frozen target`, { timeout: 60_000 }, async () => {
    const h = await harness(line, "hold");
    try {
      const app = await h.app(); const signal = new AbortController();
      const turn = app.submitPrompt({ text: "Hold" }, { abortSignal: signal.signal });
      await h.server.prompted; signal.abort();
      await assert.rejects(turn, /cancel|stop|abort/iu);
      assert.equal(h.server.calls.filter(c => c.path.endsWith(line === "1" ? "/ses_fixture/abort" : "/ses_fixture/interrupt")).length, 1);
      assert.equal(h.server.writes, 0);
      assert.ok(!h.server.calls.some(c => c.method === "DELETE"));
    } finally { await h.close(); }
  });
  for (const scenario of ["disconnect", "error"] as const) test(`OpenCode ${line}.x ${scenario} fails without replay or secret/body leakage`, { timeout: 60_000 }, async () => {
    const h = await harness(line, scenario);
    try {
      const app = await h.app();
      await assert.rejects(app.submitPrompt({ text: "Fail" }), e => /OpenCode/u.test(String((e as Error).cause)) && !/private response|synthetic-password/u.test(String((e as Error).cause)));
      assert.equal(h.server.calls.filter(c => c.path.endsWith(line === "1" ? "/prompt_async" : "/prompt")).length, 1);
    } finally { await h.close(); }
  });
}
test("the chosen server is frozen before the first prompt", { timeout: 60_000 }, async () => {
  const h = await harness("2", "plain");
  try {
    const app = await h.app(undefined, h.identity, false);
    await writeFile(h.configPath, JSON.stringify({ version: 1, agents: [], opencodeServers: { opencode: { url: "http://127.0.0.1:1" } } }));
    await assert.rejects(app.submitPrompt({ text: "No retarget" }), e => /server changed before/u.test(String((e as Error).cause)));
    assert.equal(h.server.calls.length, 0);
  } finally { await h.close(); }
});
test("configuring an HTTP server never converts an existing ACP binding on resume", { timeout: 60_000 }, async () => {
  const h = await harness("2", "plain");
  try {
    const port = await resolveExternalAgentForApp({ resume: true, sessionId: "sess_original" as SessionId, sessionStore: { sessionEntries: async () => [{ id: "original", type: "external_agent", time: { created: 1, updated: 1 }, data: { version: 1, agentId: "opencode", title: "OpenCode", useWorktree: false, acpSessionId: "acp-original" } }] } as any, workspacePath: h.home.workspace, env: h.home.env, clientVersion: "test" });
    assert.equal(port?.binding().acpSessionId, "acp-original");
    assert.equal(port?.binding().openCodeTarget, undefined);
    assert.equal(port?.constructor.name, "AcpExternalAgent");
    assert.equal(h.server.calls.length, 0); await port?.close();
  } finally { await h.close(); }
});
test("OpenCode 2.0.0 production task uses the verified 2.x session/prompt protocol", { timeout: 60_000 }, async () => {
  const h = await harness("2", "plain", "2.0.0");
  try { const app = await h.app(); assert.equal((await app.submitPrompt({ text: "Hello" })).response, "Hello over HTTP."); assert.ok(h.server.calls.some(c => c.path.endsWith("/api/session/ses_fixture/prompt"))); } finally { await h.close(); }
});
for (const version of ["1.14.18", "3.0.0", "unparseable"]) test(`OpenCode transport refuses ${version} before session/prompt creation`, { timeout: 60_000 }, async () => {
  const h = await harness("1", "plain", version);
  try { const app = await h.app(undefined, h.identity, false); await assert.rejects(app.submitPrompt({ text: "No" })); assert.ok(!h.server.calls.some(c => c.method === "POST")); } finally { await h.close(); }
});

for (const line of ["1", "2"] as const) test(`fresh ${line}.x task discovery, selection, prompt and cold resume use public NDJSON commands`, { timeout: 60_000 }, async () => {
  const h = await harness(line, "plain");
  const { FakeHost } = await import("./v4-host-harness.ts");
  const { runOrvletProtocolAgent } = await import("../src/orvlet-protocol-entrypoint.ts");
  const { openCodeTaskRequestSchema, OPENCODE_TASK_METHOD } = await import("@orvlet/shared/opencode-server");
  let host = new FakeHost();
  const attach = () => host.serverResponders.set(OPENCODE_TASK_METHOD, params => h.gateway.request(h.owner, openCodeTaskRequestSchema.parse(params)));
  attach();
  let agent = runOrvletProtocolAgent({ cwd: h.home.workspace, env: h.home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  try {
    const created = await host.command("createSession", null, { workspaceId: h.home.workspace, externalAgent: { id: "opencode", worktree: false } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as any).sessionId;
    await host.subscribe(sessionId);
    const unconfigured = await host.command("sendText", sessionId, { text: "Must not be admitted yet" });
    assert.notEqual(unconfigured.status, "accepted");
    assert.ok(!h.server.calls.some(c => c.method === "POST"));
    const discovery = await host.command("discoverExternalAgentOptions", sessionId, { agentId: "opencode" });
    assert.equal(discovery.status, "accepted", JSON.stringify(discovery));
    assert.equal((discovery.result as any).options.options.find((o: any) => o.id === "model").values[0].id, JSON.stringify(["p", "m"]));
    assert.ok(!h.server.calls.some(c => c.method === "POST"), "discovery must not create a native session or send a prompt");
    for (const [optionId, value] of [["model", JSON.stringify(["p", "m"])], ["agent", "build"]]) {
      const selected = await host.command("setExternalAgentOption", sessionId, { agentId: "opencode", optionId, value });
      assert.equal(selected.status, "accepted", JSON.stringify(selected));
    }
    const bad = await host.command("setExternalAgentOption", sessionId, { agentId: "opencode", optionId: "model", value: JSON.stringify(["missing", "missing"]) });
    assert.notEqual(bad.status, "accepted");
    const wrong = await host.command("setExternalAgentOption", sessionId, { agentId: "different", optionId: "agent", value: "plan" });
    assert.notEqual(wrong.status, "accepted");
    assert.ok(!h.server.calls.some(c => c.method === "POST"));
    const sent = await host.command("sendText", sessionId, { text: "Public Plan", planEnabled: true });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await host.waitForAnswer(sessionId, "Hello over HTTP.");
    if (line === "1") assert.equal(host.rows(sessionId).filter(r => r.kind === "reasoning").map(r => r.text).join(""), "Thinking over HTTP.");
    const creation = h.server.calls.find(c => c.method === "POST" && c.path === (line === "1" ? "/session" : "/api/session"))!;
    const prompt = h.server.calls.find(c => c.path.endsWith(line === "1" ? "/prompt_async" : "/prompt"))!;
    assert.equal(line === "1" ? prompt.body.agent : creation.body.agent, "plan");
    const entries = await h.store.sessionEntries!({ sessionID: sessionId, type: "external_agent" });
    assert.equal((entries.at(-1)!.data as any).selectedOptions.model, JSON.stringify(["p", "m"]));
    host.input.end(); await agent;
    host = new FakeHost(); attach();
    agent = runOrvletProtocolAgent({ cwd: h.home.workspace, env: h.home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
    await host.subscribe(sessionId);
    const restored = await host.command("discoverExternalAgentOptions", sessionId, { agentId: "opencode" });
    assert.equal(restored.status, "accepted", JSON.stringify(restored));
    assert.equal((restored.result as any).options.options.find((o: any) => o.id === "model").currentValue, JSON.stringify(["p", "m"]));
    const continued = await host.command("sendText", sessionId, { text: "Continue public task", planEnabled: false });
    assert.equal(continued.status, "accepted", JSON.stringify(continued));
    await host.waitFor(() => h.server.calls.filter(c => c.path.endsWith(line === "1" ? "/prompt_async" : "/prompt")).length === 2 && host.control(sessionId)?.phase !== "running", 15_000, "resumed prompt completion");
    assert.equal(h.server.calls.filter(c => c.method === "POST" && c.path === (line === "1" ? "/session" : "/api/session")).length, 1);
    if (line === "1") assert.equal(h.server.calls.filter(c => c.path.endsWith("/prompt_async"))[1]!.body.agent, "build");
    else assert.equal(h.server.calls.filter(c => c.path.endsWith("/ses_fixture/agent")).at(-1)!.body.agent, "build");
  } finally { host.input.end(); await agent.catch(() => undefined); await h.close(); }
});

test("a failed public option save leaves the prior persisted and visible selection intact", { timeout: 60_000 }, async () => {
  const h = await harness("2", "plain");
  const save = h.store.saveSessionEntry.bind(h.store);
  try {
    const app = await h.app();
    const executor = new V4CommandExecutor({ getRecord: id => id === app.sessionId ? { app, traceContext: {} as any, workspace: { workspacePath: h.home.workspace }, persistence: "immediate" } : undefined });
    const command = (type: "discoverExternalAgentOptions" | "setExternalAgentOption", payload: Record<string, unknown>) => executor.execute({ commandId: randomUUID(), clientId: "synthetic", sessionId: app.sessionId, type, payload, issuedAt: Date.now() });
    h.store.saveSessionEntry = async entry => { if (entry.type === "external_agent") throw new Error("synthetic selection persistence failure"); return save(entry); };
    await assert.rejects(command("setExternalAgentOption", { agentId: "opencode", optionId: "agent", value: "plan" }), /selection persistence failure/u);
    h.store.saveSessionEntry = save;
    const view = await command("discoverExternalAgentOptions", { agentId: "opencode" });
    assert.equal(view?.type === "externalAgentOptions" && view.options.options.find(o => o.id === "agent")?.currentValue, "build");
    const entries = await h.store.sessionEntries!({ sessionID: app.sessionId, type: "external_agent" });
    assert.equal((entries.at(-1)!.data as any).selectedOptions.agent, undefined);
    assert.ok(!h.server.calls.some(c => c.method === "POST"));
  } finally { h.store.saveSessionEntry = save; await h.close(); }
});
test("Host stream lifetime closes a pending SSE read and interrupts its frozen native session", { timeout: 60_000 }, async t => {
  const h = await harness("2", "hold");
  const request = (command: OpenCodeTaskCommand) => h.gateway.request(h.owner, { sessionId: "sess_lifetime", workspace: { workspaceKey: h.home.workspace, workspacePath: h.home.workspace }, command });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const connection = await request({ op: "connect", url: h.server.url }); const token = connection.token!;
    await request({ op: "prepare", token, agent: "plan", model: { providerID: "p", modelID: "m" } });
    await request({ op: "prompt", token, messageID: "msg_lifetime", text: "Hold" });
    for (let i = 0; i < 6; i++) await request({ op: "next", token });
    const read = request({ op: "next", token }); const failed = assert.rejects(read);
    t.mock.timers.tick(30 * 60_000); await failed;
    await h.server.interrupted;
    assert.equal(h.server.calls.filter(c => c.path.endsWith("/ses_fixture/interrupt")).length, 1);
    await assert.rejects(request({ op: "next", token }), /closed or belongs/u);
    assert.equal(h.server.writes, 0);
  } finally { t.mock.timers.reset(); await h.close(); }
});
