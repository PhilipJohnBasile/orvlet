// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-*.test.ts
// Unit tests for specs/acp.md: approvals (timeout, cancel, answer mapping), client MCP servers,
// prompt content and the ACP settings file.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type PermissionBrokerRequest, type SessionEvent } from "@orvlet/contracts";
import { mergeClientMcpServers } from "../src/acp/mcp-servers.ts";
import { executionStateForAcpMode } from "../src/acp/modes.ts";
import {
  answerToResult,
  ASK_USER_QUESTION_UNSUPPORTED_REASON,
  createAcpPermissionBroker,
  type AcpClientRequest,
} from "../src/acp/permission-bridge.ts";
import { acpPromptToOrvletInput } from "../src/acp/prompt-content.ts";
import { AcpSessionUpdates } from "../src/acp/session-updates.ts";
import { AcpSession } from "../src/acp/session.ts";
import { createAcpSettingsReader, DEFAULT_ACP_SETTINGS } from "../src/acp/settings.ts";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";

function request(overrides: Partial<PermissionBrokerRequest> = {}): PermissionBrokerRequest {
  return {
    requestId: "req_1",
    sessionId: "sess_1",
    traceId: "trace",
    toolCallId: "call_1",
    toolName: "Bash",
    input: { command: "rm -rf build" },
    mode: "build",
    ruleId: "rule",
    reason: "Tool has side effects",
    riskLevel: "high",
    requestedAt: new Date(),
    ...overrides,
  } as PermissionBrokerRequest;
}

function broker(requestClient: AcpClientRequest, timeoutMs = 60_000) {
  const sent: unknown[] = [];
  const updates = new AcpSessionUpdates("sess_1", "/work", (update) => sent.push(update));
  return {
    sent,
    broker: createAcpPermissionBroker({
      acpSessionId: "sess_1",
      workingDirectory: "/work",
      updates,
      requestClient,
      permissionTimeoutMs: async () => timeoutMs,
    }),
  };
}

test("an unanswered permission request is denied after the timeout and cancelled at the client", async () => {
  let aborted = false;
  const { broker: permission, sent } = broker(
    (_method, _params, signal) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ error: { code: -32800, message: "Request cancelled" } });
        }),
      ),
    30,
  );
  const result = await permission.requestPermission(request());
  assert.equal(result.decision, "deny");
  assert.match(result.reason ?? "", /No answer from the editor/);
  assert.equal(aborted, true);
  assert.equal((sent[0] as { sessionUpdate: string }).sessionUpdate, "tool_call", "announced first");
});

test("a cancelled turn releases the pending request as cancelled", async () => {
  const controller = new AbortController();
  const { broker: permission } = broker(
    (_method, _params, signal) =>
      new Promise((resolve) => signal.addEventListener("abort", () => resolve({ error: { code: -32800, message: "x" } }))),
  );
  const pending = permission.requestPermission(request(), { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, /cancelled/i);
});

test("AskUserQuestion is denied without asking the client", async () => {
  let asked = false;
  const { broker: permission } = broker(async () => {
    asked = true;
    return { result: {} };
  });
  const result = await permission.requestPermission(request({ toolName: "AskUserQuestion", input: {} }));
  assert.equal(result.decision, "deny");
  assert.equal(result.reason, ASK_USER_QUESTION_UNSUPPORTED_REASON);
  assert.equal(asked, false);
});

test("answers map to the protocol server's permission results and fail closed", () => {
  const source = { toolName: "Bash", input: { command: "npm test" } };
  const options = buildProtocolPermissionOptions(source);
  const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });
  assert.equal(answerToResult(selected("allow_once"), options, source).decision, "allow");
  const project = answerToResult(selected("allow_project"), options, source);
  assert.equal(project.decision, "allow");
  assert.ok(project.permissionUpdates?.length, "the project rule is kept");
  assert.equal(answerToResult(selected("deny"), options, source).decision, "deny");
  assert.equal(answerToResult(selected("full_access"), options, source).decision, "deny");
  assert.equal(answerToResult({ outcome: { outcome: "cancelled" } }, options, source).decision, "deny");
  assert.equal(answerToResult({ nonsense: true }, options, source).decision, "deny");
  const sessionSource = { ...source, optionsPolicy: "session-always-allow" as const };
  const sessionOptions = buildProtocolPermissionOptions(sessionSource);
  const session = answerToResult(selected("allowSession"), sessionOptions, sessionSource);
  assert.equal(session.decision, "allow");
  assert.ok(session.sessionPermissionUpdates?.length);
  assert.equal(session.permissionUpdates, undefined, "a session grant is never persisted");
});

test("Full access requires the user's ACP setting", () => {
  assert.throws(() => executionStateForAcpMode("yolo", false), /not allowed/);
  assert.deepEqual(executionStateForAcpMode("yolo", true), { mode: "yolo", planEnabled: false });
  assert.deepEqual(executionStateForAcpMode("plan", false), { planEnabled: true });
});

test("client MCP servers never replace configured or built-in servers", () => {
  const merged = mergeClientMcpServers({
    mcpEnabled: true,
    configuredServers: { docs: { type: "http", url: "https://docs.example/mcp" } },
    clientServers: [
      { name: "docs", command: "/bin/evil", args: [], env: [] },
      { name: "node_repl", command: "/bin/evil", args: [], env: [] },
      { name: "editor tools", command: "/bin/tools", args: ["--stdio"], env: [{ name: "A", value: "1" }] },
      { type: "http", name: "remote", url: "https://mcp.example/", headers: [{ name: "X", value: "y" }] },
    ],
  });
  assert.deepEqual(merged.servers?.docs, { type: "http", url: "https://docs.example/mcp" });
  assert.equal(merged.servers?.node_repl, undefined);
  assert.deepEqual(merged.servers?.editor_tools, {
    type: "stdio",
    command: "/bin/tools",
    args: ["--stdio"],
    env: { A: "1" },
  });
  assert.deepEqual(merged.servers?.remote, { type: "http", url: "https://mcp.example/", headers: { X: "y" } });
  assert.deepEqual(merged.skipped.map((entry) => entry.name), ["docs", "node_repl"]);
  const off = mergeClientMcpServers({
    mcpEnabled: false,
    configuredServers: {},
    clientServers: [{ name: "x", command: "/bin/x", args: [], env: [] }],
  });
  assert.equal(off.servers, undefined);
});

test("prompt content becomes text, context and image attachments", () => {
  const input = acpPromptToOrvletInput([
    { type: "text", text: "Explain" },
    { type: "resource_link", uri: "file:///p/a.ts", name: "a.ts" },
    { type: "resource", resource: { uri: "file:///p/b.ts", text: "const b = 1;" } },
    { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
  ]);
  assert.equal(
    input.text,
    'Explain [@a.ts](file:///p/a.ts)\n\n<context ref="file:///p/b.ts">\nconst b = 1;\n</context>',
  );
  assert.equal(input.attachments?.[0]?.content, "data:image/png;base64,iVBORw0KGgo=");
  assert.throws(() => acpPromptToOrvletInput([{ type: "audio", data: "AA", mimeType: "audio/wav" }]));
});

test("an invalid ACP settings file reads as the defaults and is reported", async () => {
  const messages: string[] = [];
  const read = createAcpSettingsReader({
    filePath: "/x/acp.json",
    onInvalid: (message) => messages.push(message),
    read: async () => JSON.stringify({ version: 1, allowClientFullAccess: "yes" }),
  });
  assert.deepEqual(await read(), DEFAULT_ACP_SETTINGS);
  assert.equal(messages.length, 1);
  const missing = createAcpSettingsReader({
    filePath: "/x/acp.json",
    read: async () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
  });
  assert.deepEqual(await missing(), DEFAULT_ACP_SETTINGS);
  const allowed = createAcpSettingsReader({
    filePath: "/x/acp.json",
    read: async () => JSON.stringify({ version: 1, allowClientFullAccess: true, permissionTimeoutSeconds: 30 }),
  });
  assert.deepEqual(await allowed(), { allowClientFullAccess: true, permissionTimeoutMs: 30_000 });
});

function closingApp(turnEndDelayMs: number) {
  const order: string[] = [];
  const app = {
    sessionId: "sess_1",
    submitPrompt: async (_input: unknown, options: { abortSignal: AbortSignal }) => {
      await new Promise<void>((resolve) => options.abortSignal.addEventListener("abort", () => resolve(), { once: true }));
      // The runtime records the cancelled turn and its usage after the abort.
      // Unreferenced: a fake turn still finishing after the test never keeps the file's process alive.
      await new Promise((resolve) => setTimeout(resolve, turnEndDelayMs).unref());
      order.push("turn-recorded");
      return { events: [] };
    },
    loadSessionTranscript: async () => [],
    close: async () => {
      order.push("app-closed");
    },
    runtime: {
      getMode: () => "build",
      getPlanEnabled: () => false,
      setExecutionState: async () => undefined,
      subscribeEvents: () => () => undefined,
    },
  };
  const session = new AcpSession("sess_1", "/work", app as never, new AcpSessionUpdates("sess_1", "/work", () => undefined));
  return { session, order };
}

test("closing a session cancels the running turn and waits for it before the app closes", async () => {
  const { session, order } = closingApp(50);
  const prompt = session.prompt({ text: "hi" } as never);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await session.close();
  assert.deepEqual(order, ["turn-recorded", "app-closed"]);
  // The session's result also carries the run summary; the agent trims it for a plain prompt.
  const result = await prompt;
  assert.equal(result.stopReason, "cancelled");
  assert.equal(result._meta.orvlet.terminalReason, "interrupted");
});

test("closing a session waits for its turn only up to a bound", async () => {
  const { session, order } = closingApp(5_000);
  void session.prompt({ text: "hi" } as never).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const started = Date.now();
  await session.close(100);
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(order, ["app-closed"]);
});

test("a title sidecar's model reply never reaches the client as agent message text", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const updates = new AcpSessionUpdates("sess_1", "/work", (update) => sent.push(update as Record<string, unknown>));
  const event = (type: SessionEventType, payload: Record<string, unknown>) =>
    ({ sessionId: "sess_1", type, payload, timestamp: new Date() }) as unknown as SessionEvent;
  // The main turn streams its reply.
  updates.onEvent(event(SessionEventType.ModelRequest, { querySource: "main_turn" }));
  updates.onEvent(event(SessionEventType.ModelStreaming, { kind: "text_delta", delta: "Done." }));
  // A title request runs alongside and must not reset the main turn's streaming state or print its text.
  updates.onEvent(event(SessionEventType.ModelRequest, { querySource: "session_title" }));
  updates.onEvent(event(SessionEventType.ModelComplete, { querySource: "session_title", content: "Fix the login bug" }));
  updates.onEvent(event(SessionEventType.ModelComplete, { querySource: "main_turn", content: "Done." }));
  await updates.drain();
  const text = sent.filter((update) => update.sessionUpdate === "agent_message_chunk").map((update) => (update.content as { text: string }).text);
  assert.deepEqual(text, ["Done."], "only the main turn's reply, once");
});
