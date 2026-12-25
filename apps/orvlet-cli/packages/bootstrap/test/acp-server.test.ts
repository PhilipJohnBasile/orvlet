// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-*.test.ts
// End-to-end tests for specs/acp.md: a fake ACP client drives the real Orvlet runtime against a
// scripted OpenAI-compatible model server in an isolated home.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;
const stderr: string[] = [];

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  client = new FakeAcpClient();
  server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: (text: string) => (stderr.push(String(text)), true) } as never,
    version: "test",
  });
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

async function newSession(): Promise<string> {
  const response = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return (response.result as { sessionId: string }).sessionId;
}

test("initialize negotiates protocol version 1 without authentication", { timeout: 60_000 }, async () => {
  const early = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  assert.equal((early.error as { code: number }).code, -32600);
  const response = await client.call("initialize", { protocolVersion: 2, clientCapabilities: {} });
  const result = response.result as Record<string, any>;
  assert.equal(result.protocolVersion, 1);
  assert.deepEqual(result.authMethods, []);
  assert.equal(result.agentCapabilities.loadSession, true);
  assert.equal(result.agentCapabilities.promptCapabilities.embeddedContext, true);
  assert.equal(result.agentInfo.name, "orvlet");
});

test("a prompt streams message chunks and ends the turn", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  model.script.push({ text: ["Hello ", "from ", "Orvlet"] });
  const response = await client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Say hello" }],
  });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  assert.deepEqual(response.result, { stopReason: "end_turn" });
  const text = client
    .updates(sessionId)
    .filter((update) => update.sessionUpdate === "agent_message_chunk")
    .map((update) => (update.content as { text: string }).text)
    .join("");
  assert.equal(text, "Hello from Orvlet");
});

function permissionRequests() {
  return client.serverRequests.filter((request) => request.method === "session/request_permission");
}

test("a Write that needs approval runs after the client approves once", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  const target = join(home.workspace, "approved.txt");
  model.script.push(
    { toolCall: { id: "call_write_ok", name: "Write", arguments: { file_path: target, content: "approved\n" } } },
    { text: ["Wrote the file."] },
  );
  const before = permissionRequests().length;
  client.onServerRequest = (request) => {
    const params = request.params as { options: { optionId: string; kind: string }[] };
    const once = params.options.find((option) => option.kind === "allow_once");
    return { outcome: { outcome: "selected", optionId: once!.optionId } };
  };
  const response = await client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Create approved.txt" }],
  });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
  const asked = permissionRequests().slice(before);
  assert.equal(asked.length, 1);
  const params = asked[0]!.params as Record<string, any>;
  assert.equal(params.sessionId, sessionId);
  assert.equal(params.toolCall.toolCallId, "call_write_ok");
  assert.equal(params.toolCall.kind, "edit");
  assert.deepEqual(
    params.options.map((option: { kind: string }) => option.kind),
    ["allow_once", "allow_always", "reject_once"],
  );
  assert.deepEqual(params.toolCall.content, [
    { type: "diff", path: target, oldText: null, newText: "approved\n" },
  ]);
  assert.equal(await readFile(target, "utf8"), "approved\n");
  const updates = client.updates(sessionId);
  const announced = updates.findIndex(
    (update) => update.sessionUpdate === "tool_call" && update.toolCallId === "call_write_ok",
  );
  assert.ok(announced >= 0, "the tool call is announced");
  const completed = updates.find(
    (update) =>
      update.sessionUpdate === "tool_call_update" &&
      update.toolCallId === "call_write_ok" &&
      update.status === "completed",
  );
  assert.ok(completed, "the tool call completes");
});

test("a denied Write is not run and the tool call fails", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  const target = join(home.workspace, "denied.txt");
  model.script.push(
    { toolCall: { id: "call_write_denied", name: "Write", arguments: { file_path: target, content: "no\n" } } },
    { text: ["Understood."] },
  );
  client.onServerRequest = (request) => {
    const params = request.params as { options: { optionId: string; kind: string }[] };
    const reject = params.options.find((option) => option.kind === "reject_once");
    return { outcome: { outcome: "selected", optionId: reject!.optionId } };
  };
  const response = await client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Create denied.txt" }],
  });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
  await assert.rejects(readFile(target, "utf8"), { code: "ENOENT" });
  const failed = client
    .updates(sessionId)
    .find(
      (update) =>
        update.sessionUpdate === "tool_call_update" &&
        update.toolCallId === "call_write_denied" &&
        update.status === "failed",
    );
  assert.ok(failed, "the denied tool call is reported as failed");
});

test("session/cancel stops a streaming turn with the cancelled stop reason", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  model.script.push({ stall: true });
  const requestsBefore = model.turnRequests.length;
  const pending = client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Think long" }] });
  // The model request is in flight and the model server never finishes it.
  await client.waitFor(() => model.turnRequests.length > requestsBefore);
  client.notify("session/cancel", { sessionId });
  const response = await pending;
  assert.deepEqual(response.result, { stopReason: "cancelled" }, JSON.stringify(response.error));
});

test("cancelling while a permission request waits releases it without running the tool", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  const target = join(home.workspace, "never.txt");
  model.script.push({
    toolCall: { id: "call_write_pending", name: "Write", arguments: { file_path: target, content: "x" } },
  });
  const before = permissionRequests().length;
  client.onServerRequest = () => undefined; // The editor never answers.
  const pending = client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Write" }] });
  await client.waitFor(() => permissionRequests().length > before);
  const requestId = permissionRequests().at(-1)!.id;
  client.notify("session/cancel", { sessionId });
  const response = await pending;
  assert.deepEqual(response.result, { stopReason: "cancelled" }, JSON.stringify(response.error));
  await client.waitFor(() =>
    client.notifications.some(
      (message) =>
        message.method === "$/cancel_request" &&
        (message.params as { requestId: unknown }).requestId === requestId,
    ),
  );
  await assert.rejects(readFile(target, "utf8"), { code: "ENOENT" });
});

test("set_mode switches modes and refuses Full access unless the user allows it", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  const edit = await client.call("session/set_mode", { sessionId, modeId: "edit" });
  assert.deepEqual(edit.result, {});
  assert.ok(
    client
      .updates(sessionId)
      .some((update) => update.sessionUpdate === "current_mode_update" && update.currentModeId === "edit"),
  );
  const plan = await client.call("session/set_mode", { sessionId, modeId: "plan" });
  assert.deepEqual(plan.result, {});
  const yolo = await client.call("session/set_mode", { sessionId, modeId: "yolo" });
  assert.equal((yolo.error as { code: number }).code, -32602);
  assert.match((yolo.error as { message: string }).message, /Full access is not allowed/);
  const unknown = await client.call("session/set_mode", { sessionId, modeId: "turbo" });
  assert.equal((unknown.error as { code: number }).code, -32602);

  await writeFile(
    join(home.home, ".orvlet", "cli", "acp.json"),
    JSON.stringify({ version: 1, allowClientFullAccess: true }),
  );
  try {
    const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    const result = created.result as { sessionId: string; modes: { currentModeId: string; availableModes: { id: string }[] } };
    assert.equal(result.modes.currentModeId, "build", "a new session never starts in Full access");
    assert.ok(result.modes.availableModes.some((mode) => mode.id === "yolo"));
    const allowed = await client.call("session/set_mode", { sessionId: result.sessionId, modeId: "yolo" });
    assert.deepEqual(allowed.result, {});
  } finally {
    await writeFile(join(home.home, ".orvlet", "cli", "acp.json"), JSON.stringify({ version: 1 }));
  }
});

test("session/load replays the stored conversation and session/list finds it", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  model.script.push({ text: ["Stored answer"] });
  await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Remember me" }] });
  const listed = await client.call("session/list", { cwd: home.workspace });
  const sessions = (listed.result as { sessions: { sessionId: string; cwd: string }[] }).sessions;
  assert.ok(sessions.some((session) => session.sessionId === sessionId && session.cwd === home.workspace));

  const before = client.notifications.length;
  const loaded = await client.call("session/load", { sessionId, cwd: home.workspace, mcpServers: [] });
  assert.equal(loaded.error, undefined, JSON.stringify(loaded.error));
  assert.equal((loaded.result as { modes: { currentModeId: string } }).modes.currentModeId, "build");
  const replayed = client.notifications
    .slice(before)
    .map((message) => (message.params as { update: Record<string, any> }).update);
  assert.ok(replayed.some((update) => update.sessionUpdate === "user_message_chunk" && update.content.text === "Remember me"));
  assert.ok(replayed.some((update) => update.sessionUpdate === "agent_message_chunk" && /Stored answer/.test(update.content.text)));

  const otherFolder = await client.call("session/load", { sessionId, cwd: home.home, mcpServers: [] });
  assert.equal((otherFolder.error as { code: number }).code, -32002);
});

test("invalid messages get JSON-RPC errors", { timeout: 60_000 }, async () => {
  client.writeRaw("{not json");
  assert.equal(((await client.waitForResponseWithoutId()).error as { code: number }).code, -32700);
  const noJsonRpc = await client.sendRaw(99, { method: "initialize", params: { protocolVersion: 1 } });
  assert.equal((noJsonRpc.error as { code: number }).code, -32600);
  const badVersion = await client.call("initialize", { protocolVersion: "one" });
  assert.equal((badVersion.error as { code: number }).code, -32602);
  const unknown = await client.call("session/fly", {});
  assert.equal((unknown.error as { code: number }).code, -32601);
  const noCwd = await client.call("session/new", { mcpServers: [] });
  assert.equal((noCwd.error as { code: number }).code, -32602);
  const relative = await client.call("session/new", { cwd: "project", mcpServers: [] });
  assert.equal((relative.error as { code: number }).code, -32602);
  const missingSession = await client.call("session/prompt", {
    sessionId: "sess_missing",
    prompt: [{ type: "text", text: "hi" }],
  });
  assert.equal((missingSession.error as { code: number }).code, -32002);
  const sessionId = await newSession();
  const audio = await client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "audio", data: "AAAA", mimeType: "audio/wav" }],
  });
  assert.equal((audio.error as { code: number }).code, -32602);
  const authenticate = await client.call("authenticate", { methodId: "x" });
  assert.equal((authenticate.error as { code: number }).code, -32601);
});
