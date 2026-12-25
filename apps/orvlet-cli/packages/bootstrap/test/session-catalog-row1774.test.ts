// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-catalog-row1774.test.ts
// specs/sdk-host-control.md row 1774: the session catalog lists, reads, renames, tags, forks and
// deletes stored sessions straight from the session database, without an agent. The sessions here
// are made by the real runtime (a fake ACP client and a scripted model) and then read by the catalog
// with the agent closed, except for the busy-deletion check.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { runSessionCatalogCommand, SessionCatalogError } from "../src/session-catalog.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;
let otherFolder: string;
let alpha = "";
let beta = "";

type Json = Record<string, any>;
const catalog = (request: Json) => runSessionCatalogCommand({ env: home.env, request, version: "test" }) as Promise<Json>;

before(async () => {
  model = await startFakeModel([], { skipMemoryExtraction: true });
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 131_072, promptProfile: "full" } });
  otherFolder = join(home.home, "other");
  await mkdir(otherFolder, { recursive: true });
  client = new FakeAcpClient();
  // The subagent tool asks; the person (this test) allows it once.
  client.onServerRequest = (request) => {
    const params = request.params as { options: Array<{ optionId: string; kind: string }> };
    return { outcome: { outcome: "selected", optionId: params.options.find((option) => option.kind === "allow_once")!.optionId } };
  };
  server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const open = async (cwd: string, text: string, steps: Parameters<typeof model.script.push>) => {
    const created = await client.call("session/new", { cwd, mcpServers: [] });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    model.script.push(...steps);
    const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return sessionId;
  };
  // Alpha: a turn that starts a subagent (parent step, the child's reply, the parent's final answer).
  alpha = await open(home.workspace, "Look around with a subagent", [
    { toolCall: { id: "call_agent", name: "Agent", arguments: { description: "Look around", prompt: "List what you see", subagent_type: "Explore" } } },
    { text: ["The child saw nothing."] },
    { text: ["Alpha done."] },
  ]);
  beta = await open(otherFolder, "Say hello from beta", [{ text: ["Beta says hello."] }]);
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

test("list pages root sessions by folder and kind, newest first, with a cursor", { timeout: 120_000 }, async () => {
  const everything = await catalog({ op: "list", limit: 50 });
  const ids = everything.sessions.map((session: Json) => session.sessionId);
  assert.ok(ids.includes(alpha) && ids.includes(beta));
  assert.ok(everything.sessions.every((session: Json) => session.source === "interactive" && session.parentSessionId === undefined));
  const times = everything.sessions.map((session: Json) => Date.parse(session.updatedAt));
  assert.deepEqual([...times].sort((a, b) => b - a), times, "newest first");

  const inAlpha = await catalog({ op: "list", directory: home.workspace });
  assert.deepEqual(inAlpha.sessions.map((session: Json) => session.sessionId), [alpha]);
  assert.equal(inAlpha.sessions[0].directory, home.workspace);

  const page = await catalog({ op: "list", limit: 1 });
  assert.equal(page.sessions.length, 1);
  assert.ok(page.nextCursor, "more sessions remain");
  const next = await catalog({ op: "list", limit: 1, cursor: page.nextCursor });
  assert.equal(next.sessions.length, 1);
  assert.notEqual(next.sessions[0].sessionId, page.sessions[0].sessionId);

  const subagentKinds = await catalog({ op: "list", source: ["subagent_child"] });
  assert.ok(subagentKinds.sessions.length >= 1, "subagent sessions are listed when asked for");
  assert.ok(subagentKinds.sessions.every((session: Json) => session.source === "subagent_child" && session.parentSessionId === alpha));
});

test("get reads one session's metadata and messages, with system messages only when asked", { timeout: 120_000 }, async () => {
  const visible = await catalog({ op: "get", sessionId: beta });
  assert.equal(visible.session.sessionId, beta);
  assert.equal(visible.session.directory, otherFolder);
  const roles = visible.messages.map((message: Json) => message.role);
  assert.deepEqual(roles.slice(0, 2), ["user", "assistant"]);
  assert.equal(visible.messages[0].text, "Say hello from beta");
  assert.ok(visible.messages.at(-1).text.includes("Beta says hello."));
  assert.ok(visible.messages.every((message: Json) => message.system === false));

  const withSystem = await catalog({ op: "get", sessionId: beta, includeSystemMessages: true });
  assert.ok(withSystem.messages.length >= visible.messages.length);
  await assert.rejects(catalog({ op: "get", sessionId: "sess_does_not_exist" }), (error: unknown) => error instanceof SessionCatalogError && error.code === "not_found");
});

test("subagents lists a session's subagents with their transcripts and parent links", { timeout: 120_000 }, async () => {
  const result = await catalog({ op: "subagents", sessionId: alpha });
  assert.equal(result.sessionId, alpha);
  assert.equal(result.subagents.length, 1);
  const [child] = result.subagents;
  assert.equal(child.parentSessionId, alpha);
  assert.equal(child.source, "subagent_child");
  assert.ok(child.messages.some((message: Json) => message.text.includes("The child saw nothing.")));
  const none = await catalog({ op: "subagents", sessionId: beta });
  assert.deepEqual(none.subagents, []);
});

test("rename and tag change the stored session; tags can be filtered, added to and removed", { timeout: 120_000 }, async () => {
  const renamed = await catalog({ op: "rename", sessionId: beta, title: "Renamed by a program" });
  assert.equal(renamed.session.title, "Renamed by a program");
  assert.equal((await catalog({ op: "get", sessionId: beta })).session.title, "Renamed by a program");

  assert.deepEqual((await catalog({ op: "tag", sessionId: beta, tags: ["review", "q4"] })).tags, ["review", "q4"]);
  assert.deepEqual((await catalog({ op: "tag", sessionId: beta, mode: "add", tags: ["q4", "extra"] })).tags, ["review", "q4", "extra"]);
  assert.deepEqual((await catalog({ op: "tag", sessionId: beta, mode: "remove", tags: ["q4"] })).tags, ["review", "extra"]);
  const tagged = await catalog({ op: "list", tag: "review" });
  assert.deepEqual(tagged.sessions.map((session: Json) => session.sessionId), [beta]);
  assert.deepEqual(tagged.sessions[0].tags, ["review", "extra"]);
  assert.deepEqual((await catalog({ op: "list", tag: "missing" })).sessions, []);
  await assert.rejects(catalog({ op: "tag", sessionId: beta, tags: ["not valid!"] }), (error: unknown) => error instanceof SessionCatalogError && error.code === "invalid");
});

test("fork copies a session (through a message) into a new fork session and leaves the original alone", { timeout: 120_000 }, async () => {
  const original = await catalog({ op: "get", sessionId: beta });
  const firstMessage = original.messages[0].id;
  const forked = await catalog({ op: "fork", sessionId: beta, atMessageId: firstMessage, title: "Fork of beta" });
  assert.equal(forked.forkedFrom, beta);
  assert.equal(forked.copiedMessageCount, 1);
  const copy = await catalog({ op: "get", sessionId: forked.sessionId });
  assert.equal(copy.session.title, "Fork of beta");
  assert.equal(copy.session.source, "fork");
  assert.equal(copy.session.directory, otherFolder);
  assert.deepEqual(copy.messages.map((message: Json) => message.text), ["Say hello from beta"]);
  assert.notEqual(copy.messages[0].id, firstMessage, "message ids are new");
  const unchanged = await catalog({ op: "get", sessionId: beta });
  assert.equal(unchanged.messages.length, original.messages.length);
  await assert.rejects(catalog({ op: "fork", sessionId: beta, atMessageId: "msg_nope" }), (error: unknown) => error instanceof SessionCatalogError && error.code === "invalid");

  // The fork opens like any stored session of that folder.
  const resumed = await client.call("session/resume", { sessionId: forked.sessionId, cwd: otherFolder, mcpServers: [] });
  assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
  await client.call("session/close", { sessionId: forked.sessionId });
});

test("delete removes a session with its subagent transcripts, and is refused while an agent has it open", { timeout: 120_000 }, async () => {
  // Alpha is still open in the agent: the deletion is refused and nothing is removed.
  await assert.rejects(catalog({ op: "delete", sessionId: alpha }), (error: unknown) => error instanceof SessionCatalogError && error.code === "busy");
  assert.equal((await catalog({ op: "subagents", sessionId: alpha })).subagents.length, 1);

  const closed = await client.call("session/close", { sessionId: alpha });
  assert.equal(closed.error, undefined);
  // The agent process still holds its claim on every session it opened until it exits.
  await assert.rejects(catalog({ op: "delete", sessionId: alpha }), (error: unknown) => error instanceof SessionCatalogError && error.code === "busy");
  client.input.end();
  await server;
  const childIds = (await catalog({ op: "subagents", sessionId: alpha })).subagents.map((child: Json) => child.sessionId);
  const deleted = await catalog({ op: "delete", sessionId: alpha });
  assert.ok(deleted.deleted.includes(alpha));
  for (const childId of childIds) assert.ok(deleted.deleted.includes(childId), "the subagent transcript goes too");
  await assert.rejects(catalog({ op: "get", sessionId: alpha }), (error: unknown) => error instanceof SessionCatalogError && error.code === "not_found");
  for (const childId of childIds)
    await assert.rejects(catalog({ op: "get", sessionId: childId }), (error: unknown) => error instanceof SessionCatalogError && error.code === "not_found");
  await assert.rejects(catalog({ op: "delete", sessionId: childIds[0] ?? "sess_x" }), (error: unknown) => error instanceof SessionCatalogError);
});

test("a malformed request is refused before the database is opened", async () => {
  for (const request of [{ op: "list", limit: 0 }, { op: "get" }, { op: "rename", sessionId: "sess_a", title: "  " }, { op: "list", surprise: true }, { op: "nope" }]) {
    await assert.rejects(catalog(request), (error: unknown) => error instanceof SessionCatalogError && error.code === "invalid", JSON.stringify(request));
  }
});
