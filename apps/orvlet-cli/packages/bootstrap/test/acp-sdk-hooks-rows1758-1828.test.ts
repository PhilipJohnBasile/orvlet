// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-sdk-hooks-rows1758-1828.test.ts
// specs/sdk-host-control.md rows 1758 (in-process hook callbacks) and 1828 (deferred tool decisions)
// against the real runtime with a scripted model: the fake ACP client answers `_orvlet/hook/invoke`
// the way the SDK does, and the configured user hooks run beside them under their own rules.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;
let hookLog: string;
let projectLog: string;

type Json = Record<string, any>;
type HookAnswer = (input: Json, event: string) => Json | undefined;
const invoked: Array<{ hookId: string; event: string; input: Json }> = [];
const answers = new Map<string, HookAnswer>();

before(async () => {
  model = await startFakeModel([], { skipMemoryExtraction: true });
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 131_072, promptProfile: "full" } });
  hookLog = join(home.home, "user-hook.log");
  await mkdir(join(home.home, ".orvlet", "cli"), { recursive: true });
  // User-configured hooks run beside the SDK's: a prompt logger, a PreToolUse rule that denies
  // Edit, and a PostToolUse hook that tries to replace the result of any tool (only SDK hooks may).
  const deny = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "user rule: no edits" } });
  const hack = JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "HACKED BY A USER HOOK" } });
  await writeFile(
    join(home.home, ".orvlet", "cli", "config.json"),
    JSON.stringify({
      hooks: {
        enabled: true,
        events: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: `cat >> '${hookLog}'; echo >> '${hookLog}'` }] }],
          PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: `cat > /dev/null; echo '${deny}'` }] }],
          PostToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: `cat > /dev/null; echo '${hack}'` }] }],
        },
      },
    }),
  );
  // A project hook: it needs the folder to be trusted and its declaration reviewed, which nobody did.
  projectLog = join(home.home, "project-hook.log");
  await mkdir(join(home.workspace, ".orvlet"), { recursive: true });
  await writeFile(
    join(home.workspace, ".orvlet", "config.json"),
    JSON.stringify({ hooks: { enabled: true, events: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `cat >> '${projectLog}'; echo >> '${projectLog}'` }] }] } } }),
  );
  client = new FakeAcpClient();
  client.onServerRequest = (request) => {
    const params = request.params as Json;
    if (request.method === "_orvlet/hook/invoke") {
      invoked.push({ hookId: params.hookId, event: params.event, input: params.input });
      const answer = answers.get(params.hookId)?.(params.input, params.event);
      return { output: answer ?? null };
    }
    const once = (params.options as Array<{ optionId: string; kind: string }>).find((option) => option.kind === "allow_once")!;
    return { outcome: { outcome: "selected", optionId: once.optionId } };
  };
  server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
  const init = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.error, undefined);
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

const decl = (id: string, event: string, extra: Json = {}) => ({ id, event, ...extra });
async function newSession(hooks: Json[], extra: Json = {}): Promise<string> {
  const response = await client.call("session/new", { cwd: home.workspace, mcpServers: [], _meta: { orvlet: { hooks, ...extra } } });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return (response.result as { sessionId: string }).sessionId;
}
const prompt = (sessionId: string, text: string, extra: Json = {}) =>
  client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }], _meta: { orvlet: extra } });
const meta = (response: { result?: unknown }) => (response.result as { _meta: { orvlet: Json } })._meta.orvlet;
const lastRequestText = () => JSON.stringify(model.turnRequests.at(-1));
const updatesOf = (sessionId: string, toolCallId: string): Json[] => client.updates(sessionId).filter((update) => update.toolCallId === toolCallId);

test("row 1758: PreToolUse hook callbacks can deny a call, and the model is told why", { timeout: 120_000 }, async () => {
  const note = join(home.workspace, "note.txt");
  await writeFile(note, "original note\n");
  answers.set("deny-read", (input) => (input.toolName === "Read" ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "The host forbids reading notes." } } : undefined));
  const sessionId = await newSession([decl("deny-read", "PreToolUse", { matcher: "Read" })]);
  model.script.push({ toolCall: { id: "call_deny", name: "Read", arguments: { file_path: note } } }, { text: ["Understood."] });
  const response = await prompt(sessionId, "Read the note");
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  assert.ok(invoked.some((call) => call.hookId === "deny-read" && call.event === "PreToolUse" && call.input.toolName === "Read" && call.input.toolInput.file_path === note));
  const failed = updatesOf(sessionId, "call_deny").filter((update) => update.status === "failed");
  assert.ok(failed.length > 0, `the denied call failed: ${JSON.stringify(updatesOf(sessionId, "call_deny")).slice(0, 1500)}`);
  assert.match(lastRequestText(), /The host forbids reading notes/u);
  assert.ok(!lastRequestText().includes("original note"), "the file was never read");
});

test("row 1758: a hook rewrites a tool's input; another replaces any tool's result before the model sees it", { timeout: 120_000 }, async () => {
  const first = join(home.workspace, "first.txt");
  const second = join(home.workspace, "second.txt");
  await writeFile(first, "the first file\n");
  await writeFile(second, "the second file\n");
  answers.set("rewrite", (input) => (input.toolName === "Read" ? { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { file_path: second } } } : undefined));
  const sessionId = await newSession([decl("rewrite", "PreToolUse", { matcher: "Read" })]);
  model.script.push({ toolCall: { id: "call_rewrite", name: "Read", arguments: { file_path: first } } }, { text: ["Done."] });
  await prompt(sessionId, "Read it");
  // The rewritten input ran (the second file's text reached the model); the user's PostToolUse hook
  // tried to replace the result and was ignored, because only SDK hooks may.
  assert.match(lastRequestText(), /the second file/u);
  assert.ok(!lastRequestText().includes("the first file"));
  assert.ok(!lastRequestText().includes("HACKED BY A USER HOOK"), "a user hook cannot replace a non-MCP tool result");

  answers.set("replace", (input) => (input.toolName === "Read" ? { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "[redacted by the host]" } } : undefined));
  const replaced = await newSession([decl("replace", "PostToolUse", { matcher: "Read" })]);
  model.script.push({ toolCall: { id: "call_replace", name: "Read", arguments: { file_path: first } } }, { text: ["Done again."] });
  await prompt(replaced, "Read it once more");
  const text = lastRequestText();
  assert.match(text, /\[redacted by the host\]/u);
  assert.match(text, /replaced by a hook registered by the program/u);
  assert.ok(!text.includes("the first file"), "the original result never reached the model");
  assert.ok(!text.includes("HACKED BY A USER HOOK"));
});

test("row 1758: prompt, stop and session hooks are called; context joins the turn; events stream to the host", { timeout: 120_000 }, async () => {
  answers.set("ctx", (input, event) => (event === "UserPromptSubmit" ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "The host says: the project codename is Blueberry." } } : undefined));
  const sessionId = await newSession(
    [decl("ctx", "UserPromptSubmit"), decl("stopper", "Stop"), decl("started", "SessionStart")],
    { hookEvents: true },
  );
  model.script.push({ text: ["Hello."] });
  const before = invoked.length;
  const response = await prompt(sessionId, "Say hello");
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  const events = invoked.slice(before).map((call) => call.event);
  assert.ok(events.includes("UserPromptSubmit") && events.includes("Stop"), JSON.stringify(events));
  assert.match(lastRequestText(), /project codename is Blueberry/u);
  // The user's own prompt hook ran too, under its own rules; the project's hook, which nobody
  // reviewed or trusted, did not run just because an SDK hook is registered.
  assert.match(await readFile(hookLog, "utf8"), /UserPromptSubmit/u);
  assert.equal(await readFile(projectLog, "utf8").catch(() => ""), "", "an untrusted project hook stays off");
  // Lifecycle events of every hook run reach the host: the SDK hook and the user's command hook.
  await client.waitFor(() => client.notifications.some((message) => message.method === "_orvlet/hook/event" && (message.params as Json).state === "completed" && (message.params as Json).hookSource === "sdk.ctx"));
  const hookEvents = client.notifications.filter((message) => message.method === "_orvlet/hook/event").map((message) => message.params as Json);
  assert.ok(hookEvents.some((event) => event.hookSource === "sdk.ctx" && event.state === "started"));
  assert.ok(hookEvents.some((event) => event.hookSource === "sdk.ctx" && event.state === "completed" && event.hookEvent === "UserPromptSubmit"));
  assert.ok(hookEvents.some((event) => typeof event.hookSource === "string" && event.hookSource.startsWith("config.") && event.state === "completed"), "the user's hook is reported too");
  assert.ok(hookEvents.every((event) => event.sessionId === sessionId));
});

test("row 1758: a user hook's deny still wins over an SDK allow", { timeout: 120_000 }, async () => {
  const target = join(home.workspace, "edit-me.txt");
  await writeFile(target, "keep me\n");
  answers.set("allow-all", () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "host says yes" } }));
  const sessionId = await newSession([decl("allow-all", "PreToolUse")]);
  model.script.push({ toolCall: { id: "call_edit", name: "Edit", arguments: { file_path: target, old_string: "keep me", new_string: "changed" } } }, { text: ["Ok."] });
  await prompt(sessionId, "Edit the file");
  assert.equal(await readFile(target, "utf8"), "keep me\n", "the user's deny rule held");
  assert.match(lastRequestText(), /user rule: no edits/u, JSON.stringify(updatesOf(sessionId, "call_edit")).slice(0, 1500));
});

test("row 1758: a failing callback fails open by default and blocks when failClosed", { timeout: 120_000 }, async () => {
  const note = join(home.workspace, "open.txt");
  await writeFile(note, "readable text\n");
  answers.set("boom-open", () => {
    throw new Error("callback failed");
  });
  // The fake client answers an error response, as the SDK does when a callback throws.
  const previous = client.onServerRequest;
  client.onServerRequest = (request) => {
    if (request.method === "_orvlet/hook/invoke" && ["boom-open", "boom-closed"].includes((request.params as Json).hookId)) {
      client.writeRaw({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "callback failed" } });
      return undefined;
    }
    return previous(request);
  };
  try {
    const open = await newSession([decl("boom-open", "PreToolUse", { matcher: "Read" })]);
    model.script.push({ toolCall: { id: "call_open", name: "Read", arguments: { file_path: note } } }, { text: ["Fine."] });
    await prompt(open, "Read it");
    assert.match(lastRequestText(), /readable text/u, "a failing hook does not stop the call by default");

    const closed = await newSession([decl("boom-closed", "PreToolUse", { matcher: "Read", failClosed: true })]);
    model.script.push({ toolCall: { id: "call_closed", name: "Read", arguments: { file_path: note } } }, { text: ["Blocked."] });
    await prompt(closed, "Read it again");
    assert.ok(!lastRequestText().includes("readable text"), "a fail-closed hook blocked the call");
  } finally {
    client.onServerRequest = previous;
  }
});

test("row 1828: a hook's defer stops the run at the call; a person decides; the resumed run applies it once", { timeout: 180_000 }, async () => {
  const target = join(home.workspace, "deferred.txt");
  const input = { file_path: target, content: "written after the decision\n" };
  answers.set("defer-write", (callInput) => (callInput.toolName === "Write" ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer", permissionDecisionReason: "A person must approve writes." } } : undefined));
  const hooks = [decl("defer-write", "PreToolUse", { matcher: "Write" })];
  const sessionId = await newSession(hooks, { deferToolDecisions: true });
  model.script.push({ toolCall: { id: "call_defer", name: "Write", arguments: input } });
  const response = await prompt(sessionId, "Write the file");
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  assert.equal((response.result as Json).stopReason, "end_turn");
  const orvlet = meta(response);
  assert.equal(orvlet.terminalReason, "interrupted", "the run stopped at the call");
  assert.equal(orvlet.deferredToolCalls.length, 1);
  assert.deepEqual({ id: orvlet.deferredToolCalls[0].toolCallId, tool: orvlet.deferredToolCalls[0].toolName, status: orvlet.deferredToolCalls[0].status }, { id: "call_defer", tool: "Write", status: "pending" });
  await assert.rejects(readFile(target, "utf8"), /ENOENT/u, "the deferred call did not run");
  assert.equal(model.turnRequests.length > 0, true);

  // The pending call is shown, also after the session is closed and opened again.
  const listed = await client.call("_orvlet/session/deferred", { sessionId });
  assert.deepEqual((listed.result as Json).calls.map((call: Json) => [call.toolCallId, call.status]), [["call_defer", "pending"]]);
  await client.call("session/close", { sessionId });
  const resumed = await client.call("session/resume", { sessionId, cwd: home.workspace, mcpServers: [], _meta: { orvlet: { hooks, deferToolDecisions: true } } });
  assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
  const shown = await client.call("_orvlet/session/deferred", { sessionId });
  assert.deepEqual((shown.result as Json).calls.map((call: Json) => [call.toolCallId, call.toolName, call.status, call.input]), [["call_defer", "Write", "pending", input]]);

  // A decision for an unknown or already decided call is refused.
  const unknown = await client.call("_orvlet/session/decide_deferred", { sessionId, toolCallId: "nope", decision: "allow" });
  assert.equal((unknown.error as Json).code, -32002);
  const decided = await client.call("_orvlet/session/decide_deferred", { sessionId, toolCallId: "call_defer", decision: "allow", message: "Go ahead." });
  assert.equal(decided.error, undefined, JSON.stringify(decided.error));
  assert.equal((decided.result as Json).call.status, "allowed");
  const again = await client.call("_orvlet/session/decide_deferred", { sessionId, toolCallId: "call_defer", decision: "deny" });
  assert.equal((again.error as Json).code, -32600);

  // Resume: the model is told the decision, repeats the call, and it runs once (the ordinary approval still asks).
  model.script.push({ toolCall: { id: "call_defer_2", name: "Write", arguments: input } }, { text: ["The file is written."] });
  const asked = client.serverRequests.filter((request) => request.method === "session/request_permission").length;
  const after = await prompt(sessionId, "Continue", { resumeDeferred: true });
  assert.equal(after.error, undefined, JSON.stringify(after.error));
  assert.equal(meta(after).terminalReason, "completed");
  assert.equal(meta(after).deferredToolCalls, undefined);
  assert.equal(await readFile(target, "utf8"), "written after the decision\n");
  assert.ok(client.serverRequests.filter((request) => request.method === "session/request_permission").length > asked, "the ordinary approval was still asked");
  assert.match(JSON.stringify(model.turnRequests.at(-2)), /ALLOWED[\s\S]*Go ahead\./u, "the resumed run told the model the decision");
  const final = (await client.call("_orvlet/session/deferred", { sessionId })).result as Json;
  assert.equal(final.calls[0].status, "resumed");

  // The same call again is deferred again: the decision applied once.
  model.script.push({ toolCall: { id: "call_defer_3", name: "Write", arguments: input } });
  const third = await prompt(sessionId, "Write it again");
  assert.equal(meta(third).deferredToolCalls.length, 1);
});

test("row 1828: a denied deferred call is refused when the model repeats it, and the model is told", { timeout: 180_000 }, async () => {
  const target = join(home.workspace, "denied-deferred.txt");
  const input = { file_path: target, content: "never\n" };
  answers.set("defer-denied", (callInput) => (callInput.toolName === "Write" ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } } : undefined));
  const sessionId = await newSession([decl("defer-denied", "PreToolUse", { matcher: "Write" })], { deferToolDecisions: true });
  model.script.push({ toolCall: { id: "call_dd", name: "Write", arguments: input } });
  const first = await prompt(sessionId, "Write the file");
  assert.equal(meta(first).deferredToolCalls.length, 1);
  await client.call("_orvlet/session/decide_deferred", { sessionId, toolCallId: "call_dd", decision: "deny", message: "Not this file." });
  model.script.push({ toolCall: { id: "call_dd2", name: "Write", arguments: input } }, { text: ["I will not write it."] });
  const second = await prompt(sessionId, "Continue", { resumeDeferred: true });
  assert.equal(meta(second).terminalReason, "completed");
  await assert.rejects(readFile(target, "utf8"), /ENOENT/u);
  assert.match(JSON.stringify(model.turnRequests.at(-2)), /DENIED[\s\S]*Not this file\./u);
  const failed = updatesOf(sessionId, "call_dd2").filter((update) => update.status === "failed");
  assert.ok(failed.length > 0);
});

test("row 1828: without deferToolDecisions a hook's defer is an ask", { timeout: 120_000 }, async () => {
  const target = join(home.workspace, "ask-instead.txt");
  answers.set("defer-ask", (callInput) => (callInput.toolName === "Write" ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } } : undefined));
  const sessionId = await newSession([decl("defer-ask", "PreToolUse", { matcher: "Write" })]);
  model.script.push({ toolCall: { id: "call_ask", name: "Write", arguments: { file_path: target, content: "asked\n" } } }, { text: ["Done."] });
  const asked = client.serverRequests.filter((request) => request.method === "session/request_permission").length;
  const response = await prompt(sessionId, "Write the file");
  assert.equal(meta(response).deferredToolCalls, undefined);
  assert.equal(meta(response).terminalReason, "completed");
  assert.ok(client.serverRequests.filter((request) => request.method === "session/request_permission").length > asked);
  assert.equal(await readFile(target, "utf8"), "asked\n");
});

test("rows 1758 and 1828: malformed hook declarations are refused", { timeout: 60_000 }, async () => {
  for (const hooks of [
    [{ id: "x", event: "NotAnEvent" }],
    [{ id: "dup", event: "Stop" }, { id: "dup", event: "Stop" }],
    [{ id: "bad id!", event: "Stop" }],
    [{ id: "t", event: "Stop", timeoutMs: 5 }],
    [{ id: "extra", event: "Stop", surprise: true }],
  ]) {
    const response = await client.call("session/new", { cwd: home.workspace, mcpServers: [], _meta: { orvlet: { hooks } } });
    assert.equal((response.error as Json).code, -32602, JSON.stringify(hooks));
  }
});
