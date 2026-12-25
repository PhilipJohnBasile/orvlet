// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/client-protocol-resources-pages-rows1832-1847.test.ts
// specs/client-protocol-extensions.md: durable resource attachments on stored tasks (row 1832) and
// paging a stored task's turns and items without loading the agent (row 1847), against the real
// ACP server, runtime and session store with a scripted model.
import assert from "node:assert/strict";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";
import { code, errorData, newSession, startAgent, type TestAgent } from "./client-protocol-helpers.ts";

let model: FakeModel;
let home: AcpHome;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

const pr = (number: number, repo = "orvlet") => ({ kind: "pull_request", host: "github.com", owner: "acme", repo, number }) as const;

async function runTurns(agent: TestAgent, sessionId: string, texts: string[]) {
  model.script.push(...texts.map((text) => ({ text: [`Answer to ${text}`] })));
  for (const text of texts) {
    const response = await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
  }
}

test("a task keeps resource references that are added, listed, found and removed without loading the agent", { timeout: 180_000 }, async () => {
  const first = await startAgent(home);
  let sessionA: string;
  let sessionB: string;
  try {
    sessionA = await newSession(first, home.workspace);
    sessionB = await newSession(first, home.workspace);
    await runTurns(first, sessionA, ["Look at the pull request"]);
    await runTurns(first, sessionB, ["Unrelated work"]);
    const added = await first.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId: sessionA, resource: pr(12) });
    assert.equal(added.error, undefined, JSON.stringify(added.error));
    assert.equal((added.result as { key: string }).key, "pull_request:github.com/acme/orvlet#12");
    assert.equal(first.client.notifications.some((message) => message.method === "_orvlet/session/resources_changed" && (message.params as { count: number }).count === 1), true, "an update notification is sent");
    // Idempotent: the same pull request (also with different case) is one reference.
    await first.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId: sessionA, resource: { ...pr(12), owner: "ACME", host: "GitHub.com" } });
    await first.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId: sessionA, resource: { kind: "url", url: "https://example.com/spec#section" } });
    await first.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId: sessionA, resource: { kind: "file", path: "/Users/someone/notes.md" } });
    const listed = await first.client.call("_orvlet/session/resources/list", { cwd: home.workspace, sessionId: sessionA });
    const resources = (listed.result as { resources: Array<{ key: string; resource: { kind: string } }> }).resources;
    assert.deepEqual(resources.map((item) => item.resource.kind), ["pull_request", "url", "file"]);
    assert.equal(resources[1]!.key, "url:https://example.com/spec", "a url's fragment is not part of its identity");

    // Attaching changed neither the history nor anything else of the task.
    const turns = await first.client.call("_orvlet/session/list_turns", { sessionId: sessionA });
    assert.equal((turns.result as { turns: unknown[] }).turns.length, 1);

    // Lookup across tasks of the folder.
    await first.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId: sessionB, resource: pr(99) });
    const found = await first.client.call("_orvlet/session/resources/find", { cwd: home.workspace, resource: pr(12) });
    assert.deepEqual((found.result as { sessions: Array<{ sessionId: string }> }).sessions.map((item) => item.sessionId), [sessionA]);
    const none = await first.client.call("_orvlet/session/resources/find", { cwd: home.workspace, resource: pr(12, "other-repo") });
    assert.deepEqual((none.result as { sessions: unknown[] }).sessions, []);
    const otherFolder = await first.client.call("_orvlet/session/resources/find", { cwd: join(home.home, "elsewhere"), resource: pr(12) });
    assert.deepEqual((otherFolder.result as { sessions: unknown[] }).sessions, [], "a different folder never matches");
  } finally {
    await first.stop();
  }

  // A new process lists them from the store alone (nothing was loaded).
  const second = await startAgent(home);
  try {
    const turnRequests = model.turnRequests.length;
    const listed = await second.client.call("_orvlet/session/resources/list", { cwd: home.workspace, sessionId: sessionA });
    assert.equal((listed.result as { resources: unknown[] }).resources.length, 3);
    const removed = await second.client.call("_orvlet/session/resources/remove", { cwd: home.workspace, sessionId: sessionA, key: "url:https://example.com/spec" });
    assert.deepEqual((removed.result as { resources: Array<{ resource: { kind: string } }> }).resources.map((item) => item.resource.kind), ["pull_request", "file"]);
    assert.equal(errorData(await second.client.call("_orvlet/session/resources/remove", { cwd: home.workspace, sessionId: sessionA, key: "url:https://example.com/spec" }))?.reason, "unknown_resource");
    // A removed reference can be attached again.
    await second.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId: sessionA, resource: { kind: "url", url: "https://example.com/spec" } });
    assert.equal(((await second.client.call("_orvlet/session/resources/list", { cwd: home.workspace, sessionId: sessionA })).result as { resources: unknown[] }).resources.length, 3);
    assert.equal(model.turnRequests.length, turnRequests, "no model request, no agent loaded");
    // Wrong folder or unknown task.
    assert.equal(code(await second.client.call("_orvlet/session/resources/list", { cwd: join(home.home, "elsewhere"), sessionId: sessionA })), -32002);
    assert.equal(code(await second.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId: "sess_none", resource: pr(1) })), -32002);
    assert.equal(code(await second.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId: sessionA, resource: { kind: "pull_request", host: "github.com" } })), -32602);
  } finally {
    await second.stop();
  }
});

test("a change made by one client reaches the other connections of the process as a notification", { timeout: 120_000 }, async () => {
  const one = await startAgent(home);
  const two = await startAgent(home);
  const three = await startAgent(home, { orvlet: { optOutNotifications: ["_orvlet/session/resources_changed"] } });
  try {
    const sessionId = await newSession(one, home.workspace);
    await runTurns(one, sessionId, ["Shared task"]);
    const changes = (agent: TestAgent) => agent.client.notifications.filter((message) => message.method === "_orvlet/session/resources_changed").map((message) => message.params as { sessionId: string; count: number });
    await one.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId, resource: pr(500, "shared") });
    await two.client.waitFor(() => changes(two).length > 0, 10_000);
    assert.deepEqual(changes(two), [{ sessionId, count: 1 }], "another connection hears about the change");
    assert.deepEqual(changes(one), [{ sessionId, count: 1 }], "and so does the connection that made it");
    await two.client.call("_orvlet/session/resources/remove", { cwd: home.workspace, sessionId, key: "pull_request:github.com/acme/shared#500" });
    await one.client.waitFor(() => changes(one).length > 1, 10_000);
    assert.deepEqual(changes(one).at(-1), { sessionId, count: 0 });
    assert.deepEqual(changes(three), [], "a connection that opted out hears nothing");
  } finally {
    await Promise.all([one.stop(), two.stop(), three.stop()]);
  }
});

test("at most 100 references per task, and forks keep them", { timeout: 240_000 }, async () => {
  const agent = await startAgent(home);
  try {
    const sessionId = await newSession(agent, home.workspace);
    await runTurns(agent, sessionId, ["Turn one", "Turn two"]);
    for (let number = 1; number <= 100; number += 1) {
      const added = await agent.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId, resource: pr(number, "bulk") });
      assert.equal(added.error, undefined, `reference ${number}: ${JSON.stringify(added.error)}`);
    }
    const over = await agent.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId, resource: pr(101, "bulk") });
    assert.equal(code(over), -32602);
    assert.equal(errorData(over)?.reason, "too_many_resources");
    // Re-adding an existing one at the limit is still fine, and a removal frees a slot.
    assert.equal((await agent.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId, resource: pr(5, "bulk") })).error, undefined);
    await agent.client.call("_orvlet/session/resources/remove", { cwd: home.workspace, sessionId, key: "pull_request:github.com/acme/bulk#5" });
    assert.equal((await agent.client.call("_orvlet/session/resources/add", { cwd: home.workspace, sessionId, resource: pr(101, "bulk") })).error, undefined);

    const listed = await agent.client.call("_orvlet/session/list_turns", { sessionId });
    const turns = (listed.result as { turns: Array<{ turnId: string }> }).turns;
    const forked = await agent.client.call("_orvlet/session/fork", { sessionId, throughTurn: turns[0]!.turnId, expectDrop: { turnIds: [turns[1]!.turnId] } });
    assert.equal(forked.error, undefined, JSON.stringify(forked.error));
    const forkId = (forked.result as { sessionId: string }).sessionId;
    const copied = await agent.client.call("_orvlet/session/resources/list", { cwd: home.workspace, sessionId: forkId });
    assert.equal(copied.error, undefined, JSON.stringify(copied.error));
    const keys = (copied.result as { resources: Array<{ key: string }> }).resources.map((item) => item.key);
    assert.equal(keys.length, 100, "the fork keeps every active reference");
    assert.equal(keys.includes("pull_request:github.com/acme/bulk#5"), false, "a removed reference is not copied");
    assert.equal(keys.includes("pull_request:github.com/acme/bulk#101"), true);
    // The fork's references are its own: removing one there leaves the original.
    await agent.client.call("_orvlet/session/resources/remove", { cwd: home.workspace, sessionId: forkId, key: "pull_request:github.com/acme/bulk#101" });
    const original = await agent.client.call("_orvlet/session/resources/list", { cwd: home.workspace, sessionId });
    assert.equal((original.result as { resources: unknown[] }).resources.length, 100);
    // The history of the original is unchanged.
    const afterTurns = await agent.client.call("_orvlet/session/list_turns", { sessionId });
    assert.equal((afterTurns.result as { turns: unknown[] }).turns.length, 2);
  } finally {
    await agent.stop();
  }
});

test("turns and items page forward and backward from any anchor, in three views, without loading the agent", { timeout: 240_000 }, async () => {
  const writer = await startAgent(home);
  let sessionId: string;
  let otherSession: string;
  try {
    sessionId = await newSession(writer, home.workspace);
    otherSession = await newSession(writer, home.workspace);
    await runTurns(writer, sessionId, ["First question", "Second question", "Third question"]);
    await runTurns(writer, otherSession, ["Other task question"]);
  } finally {
    await writer.stop();
  }
  const reader = await startAgent(home);
  try {
    const requestsBefore = model.turnRequests.length;
    const page = async (params: Record<string, unknown>) => {
      const response = await reader.client.call("_orvlet/session/page_turns", { cwd: home.workspace, sessionId, ...params });
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return response.result as {
        view: string;
        totals: { turns: number; items: number };
        turns: Array<{ turnId: string; preview: string; itemCount: number; items?: Array<{ itemId: string; role: string; preview: string; parts?: Array<{ type: string; text?: string }> }> }>;
        nextCursor: string | null;
        previousCursor: string | null;
      };
    };

    // unloaded: turns only
    const first = await page({ view: "unloaded", limit: 2 });
    assert.deepEqual(first.turns.map((turn) => turn.preview), ["First question", "Second question"]);
    assert.equal(first.turns[0]!.items, undefined, "the unloaded view carries no items");
    assert.equal(first.turns[0]!.itemCount, 2);
    assert.deepEqual(first.totals, { turns: 3, items: 6 });
    assert.equal(first.previousCursor, null);
    assert.ok(first.nextCursor);
    const second = await page({ view: "unloaded", limit: 2, cursor: first.nextCursor! });
    assert.deepEqual(second.turns.map((turn) => turn.preview), ["Third question"]);
    assert.equal(second.nextCursor, null);
    assert.ok(second.previousCursor);
    const back = await page({ view: "unloaded", limit: 5, cursor: second.previousCursor!, direction: "backward" });
    assert.deepEqual(back.turns.map((turn) => turn.preview), ["First question", "Second question"], "backward continues before the page's first turn");
    const backOne = await page({ view: "unloaded", limit: 1, cursor: second.previousCursor!, direction: "backward" });
    assert.deepEqual(backOne.turns.map((turn) => turn.preview), ["Second question"], "and the limit keeps the turns nearest the anchor");
    assert.equal(backOne.previousCursor !== null, true);

    // summary: items, a page of three at a time, forward to the end
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 6; guard += 1) {
      const next = await page({ view: "summary", limit: 3, ...(cursor ? { cursor } : {}) });
      for (const turn of next.turns) for (const item of turn.items!) seen.push(`${item.role}:${item.preview.slice(0, 20)}`);
      if (!next.nextCursor) break;
      cursor = next.nextCursor;
    }
    assert.deepEqual(seen, [
      "user:First question",
      "assistant:Answer to First ques",
      "user:Second question",
      "assistant:Answer to Second que",
      "user:Third question",
      "assistant:Answer to Third ques",
    ]);

    // from a specific item, both ways
    const all = await page({ view: "summary", limit: 100 });
    const items = all.turns.flatMap((turn) => turn.items!);
    const middle = items[2]!; // the second user message
    const forward = await page({ view: "summary", limit: 2, cursor: `item:${middle.itemId}` });
    assert.deepEqual(forward.turns.flatMap((turn) => turn.items!.map((item) => item.itemId)), [items[3]!.itemId, items[4]!.itemId], "forward continues after the anchor item, across a turn boundary");
    assert.equal(forward.turns.length, 2);
    const backward = await page({ view: "summary", limit: 2, cursor: `item:${middle.itemId}`, direction: "backward" });
    assert.deepEqual(backward.turns.flatMap((turn) => turn.items!.map((item) => item.itemId)), [items[0]!.itemId, items[1]!.itemId], "backward ends just before the anchor, in transcript order");
    assert.equal(backward.previousCursor, null);
    assert.equal(backward.nextCursor, `item:${items[1]!.itemId}`);
    const fromEnd = await page({ view: "summary", limit: 1, direction: "backward" });
    assert.equal(fromEnd.turns[0]!.items![0]!.itemId, items.at(-1)!.itemId, "backward without a cursor starts at the end");

    // full: message parts with their text
    const full = await page({ view: "full", limit: 2 });
    const parts = full.turns[0]!.items!.flatMap((item) => item.parts!);
    assert.deepEqual(parts.filter((part) => part.type === "text").map((part) => part.text), ["First question", "Answer to First question"]);

    // anchors that do not belong are refused, never guessed
    const unknown = await reader.client.call("_orvlet/session/page_turns", { cwd: home.workspace, sessionId, view: "summary", limit: 5, cursor: "item:msg_missing" });
    assert.equal(code(unknown), -32602);
    assert.equal(errorData(unknown)?.reason, "unknown_anchor");
    const otherItems = (await reader.client.call("_orvlet/session/page_turns", { cwd: home.workspace, sessionId: otherSession, view: "summary", limit: 1 })).result as { turns: Array<{ items: Array<{ itemId: string }> }> };
    const foreign = await reader.client.call("_orvlet/session/page_turns", { cwd: home.workspace, sessionId, view: "summary", limit: 5, cursor: `item:${otherItems.turns[0]!.items[0]!.itemId}` });
    assert.equal(errorData(foreign)?.reason, "unknown_anchor", "an item of another task is out of scope");
    assert.equal(errorData(await reader.client.call("_orvlet/session/page_turns", { cwd: home.workspace, sessionId, view: "unloaded", limit: 5, cursor: "turn:nope" }))?.reason, "unknown_anchor");
    assert.equal(errorData(await reader.client.call("_orvlet/session/page_turns", { cwd: home.workspace, sessionId, view: "unloaded", limit: 5, cursor: "garbage" }))?.reason, "unknown_anchor");
    assert.equal(code(await reader.client.call("_orvlet/session/page_turns", { cwd: home.workspace, sessionId, view: "everything" })), -32602);
    assert.equal(code(await reader.client.call("_orvlet/session/page_turns", { cwd: home.workspace, sessionId, limit: 101 })), -32602);
    assert.equal(code(await reader.client.call("_orvlet/session/page_turns", { cwd: join(home.home, "elsewhere"), sessionId })), -32002);
    assert.equal(model.turnRequests.length, requestsBefore, "paging made no model request and loaded no agent");
  } finally {
    await reader.stop();
  }
});
