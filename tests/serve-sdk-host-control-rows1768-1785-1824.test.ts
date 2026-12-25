// Run with: pnpm exec tsx --test tests/serve-sdk-host-control-rows1768-1785-1824.test.ts
// specs/sdk-host-control.md rows 1768 (message lifecycle and reply correlation), 1824 (resumable
// event stream with approval redelivery) and the shutting-down rejection of row 1785, against the
// real ServeRun / ServeApi / HTTP server and the SDK's OrvletServeClient. A tiny fake `orvlet acp`
// stands in for the agent (the real runtime is covered by apps/orvlet-cli/packages/bootstrap/test).
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { ServeApi } from "../apps/orvlet-cli/packages/cli/src/serve/api.ts";
import { ServeAuthenticator } from "../apps/orvlet-cli/packages/cli/src/serve/auth.ts";
import { DevicesStore } from "../apps/orvlet-cli/packages/cli/src/serve/devices-store.ts";
import { createServeHttpServer } from "../apps/orvlet-cli/packages/cli/src/serve/http-server.ts";
import { ServeRunManager } from "../apps/orvlet-cli/packages/cli/src/serve/run-manager.ts";
import { ServeRun } from "../apps/orvlet-cli/packages/cli/src/serve/serve-run.ts";
import type { ServeEvent } from "../apps/orvlet-cli/packages/cli/src/serve/run-types.ts";
import { OrvletServeClient, OrvletServeError } from "../sdk/node/src/index.ts";

const FAKE_AGENT = `
const readline = require("node:readline");
const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let turn = 0;
let current; // { turnId, finish }
let nextClientRequest = 1000;
const pendingClient = new Map();
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined && message.id !== undefined) { pendingClient.get(message.id)?.(message); pendingClient.delete(message.id); return; }
  if (message.method === "session/cancel") { current?.finish("cancelled", "interrupted"); return; }
  if (message.id === undefined) return;
  const ok = (result) => write({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code, text, data) => write({ jsonrpc: "2.0", id: message.id, error: { code, message: text, data } });
  const p = message.params || {};
  switch (message.method) {
    case "initialize": return ok({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
    case "session/new": return ok({ sessionId: "sess_fake", modes: { currentModeId: "build" } });
    case "session/close": return ok({});
    case "_orvlet/session/steer":
      if (!current) return fail(-32600, "No turn is running in this session to steer.");
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_fake", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[steer] " + p.text } } } });
      current.steered.push(p.text);
      return ok({ delivery: "joined", turnId: current.turnId });
    case "session/prompt": {
      const text = p.prompt[0].text;
      const turnId = "turn_" + ++turn;
      const sessionId = p.sessionId;
      const waitMs = /^slow:(\\d+)/.exec(text)?.[1];
      const ask = text.startsWith("ask");
      const started = Date.now();
      const finish = (stopReason, terminalReason) => {
        if (!current || current.turnId !== turnId) return;
        const steered = current.steered;
        current = undefined;
        ok({ stopReason, _meta: { orvlet: { terminalReason, turnId, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, modelRequests: 1, toolCalls: 0 }, timings: { startedAt: new Date(started).toISOString(), endedAt: new Date().toISOString(), durationMs: Date.now() - started }, text: "answer to: " + text + (steered.length ? " +" + steered.join(",") : "") } } });
      };
      current = { turnId, finish, steered: [] };
      write({ jsonrpc: "2.0", method: "_orvlet/turn/started", params: { sessionId, turnId } });
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply to: " + text } } } });
      if (ask) {
        const id = nextClientRequest++;
        pendingClient.set(id, () => finish("end_turn", "completed"));
        write({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "call_1", title: "Write a file", kind: "edit" }, options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
        return;
      }
      if (waitMs) { setTimeout(() => finish("end_turn", "completed"), Number(waitMs)); return; }
      setTimeout(() => finish("end_turn", "completed"), 5);
      return;
    }
    default: return fail(-32601, "Method not found: " + message.method);
  }
});
`;

let dir: string;
let agentScript: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-serve-host-control-"));
  agentScript = join(dir, "fake-acp-agent.cjs");
  await writeFile(agentScript, FAKE_AGENT);
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function startRun(firstPrompt: string): Promise<ServeRun> {
  const run = new ServeRun({
    id: `run_${Math.random().toString(36).slice(2, 8)}`,
    agentId: "default",
    cwd: dir,
    mode: "build",
    owner: { deviceId: "dev", name: "test" },
    version: "test",
  });
  await run.start({ command: { file: process.execPath, args: [agentScript], env: { PATH: process.env.PATH ?? "" }, cwd: dir } }, firstPrompt);
  return run;
}

const types = (run: ServeRun, type: string) => run.eventsAfter(0).filter((event) => event.type === type);
const states = (run: ServeRun, messageId: string) =>
  types(run, "message_state").filter((event) => event.data.messageId === messageId).map((event) => event.data.state);
async function until(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

test("row 1768: a message reports queued, started and completed, and the turn names the messages it answered", { timeout: 60_000 }, async () => {
  const run = await startRun("slow:150 first");
  try {
    const sent = run.send("second question", { messageId: "host-2" });
    assert.deepEqual(sent, { messageId: "host-2", state: "queued" });
    assert.deepEqual(run.summary().queuedMessageIds, ["host-2"]);
    await until(() => states(run, "host-2").includes("completed"), "host-2 to complete");
    assert.deepEqual(states(run, "host-2"), ["queued", "started", "completed"]);
    const ends = types(run, "turn_end");
    assert.equal(ends.length, 2);
    assert.equal(ends[0]!.data.terminalReason, "completed");
    assert.equal(ends[0]!.data.queuedRemaining, 1, "the second message was still queued when the first turn ended");
    assert.equal(ends[1]!.data.queuedRemaining, 0);
    assert.deepEqual(ends[1]!.data.answeredMessageIds, ["host-2"]);
    assert.equal((ends[1]!.data.usage as { totalTokens: number }).totalTokens, 3);
    // The first reply of a turn names the user messages it answers.
    const replies = types(run, "agent_message_chunk").filter((event) => event.data.answers !== undefined);
    assert.deepEqual(replies.map((event) => event.data.answers), [ends[0]!.data.answeredMessageIds, ["host-2"]]);
    assert.equal(run.summary().lastTerminalReason, "completed");
    // An id is used once.
    assert.throws(() => run.send("again", { messageId: "host-2" }), (error: Error & { code?: string }) => error.code === "conflict");
    assert.throws(() => run.send("bad id", { messageId: "no spaces allowed" }), (error: Error & { code?: string }) => error.code === "invalid_params");
  } finally {
    await run.close();
  }
});

test("row 1768: consecutive merge messages are answered by one turn; steer joins the running turn", { timeout: 60_000 }, async () => {
  const run = await startRun("slow:400 running");
  try {
    run.send("part one", { messageId: "m-a", merge: true });
    run.send("part two", { messageId: "m-b", merge: true });
    run.send("separate", { messageId: "m-c" });
    assert.deepEqual(run.summary().queuedMessageIds, ["m-a", "m-b", "m-c"]);
    run.send("steer me", { messageId: "m-steer", mode: "steer" });
    assert.equal(run.messageState("m-steer"), "started");
    await until(() => states(run, "m-c").includes("completed"), "m-c to complete");
    const ends = types(run, "turn_end");
    assert.equal(ends.length, 3);
    assert.equal(ends[0]!.data.answeredMessageIds.length, 2, "the running turn also answers the steered message");
    assert.ok((ends[0]!.data.answeredMessageIds as string[]).includes("m-steer"));
    assert.deepEqual(ends[1]!.data.answeredMessageIds, ["m-a", "m-b"]);
    assert.deepEqual(ends[2]!.data.answeredMessageIds, ["m-c"]);
    assert.deepEqual(states(run, "m-steer"), ["started", "completed"]);
    const merged = types(run, "user_message").find((event) => (event.data.messageIds as string[]).includes("m-a"))!;
    assert.equal(merged.data.text, "part one\n\npart two");
  } finally {
    await run.close();
  }
});

test("row 1768: a queued message can be cancelled by id; an interrupt keeps the queue unless cancelQueued; close discards", { timeout: 60_000 }, async () => {
  const run = await startRun("slow:2000 long");
  try {
    run.send("slow:800 q1", { messageId: "q-1" });
    run.send("slow:800 q2", { messageId: "q-2" });
    run.send("slow:800 q3", { messageId: "q-3" });
    assert.deepEqual(run.cancelMessage("q-2"), { messageId: "q-2", state: "cancelled" });
    assert.deepEqual(states(run, "q-2"), ["queued", "cancelled"]);
    assert.deepEqual(run.summary().queuedMessageIds, ["q-1", "q-3"]);
    assert.throws(() => run.cancelMessage("q-2"), (error: Error & { code?: string }) => error.code === "conflict");
    assert.throws(() => run.cancelMessage("nope"), (error: Error & { code?: string }) => error.code === "not_found");

    // A plain interrupt ends the running turn only; q-1 runs next.
    run.cancel();
    await until(() => states(run, "q-1").includes("started"), "q-1 to start after the interrupt");
    assert.equal(types(run, "turn_end")[0]!.data.terminalReason, "interrupted");
    assert.equal(types(run, "turn_end")[0]!.data.stopReason, "cancelled");
    assert.deepEqual(states(run, "q-3"), ["queued"]);

    // Interrupt with cancelQueued: the queued message is cancelled as well.
    run.send("slow:800 q4", { messageId: "q-4" });
    run.cancel({ cancelQueued: true });
    await until(() => run.summary().status === "idle" && run.summary().queuedMessages === 0, "the run to settle");
    assert.deepEqual(states(run, "q-3").at(-1), "cancelled");
    assert.deepEqual(states(run, "q-4").at(-1), "cancelled");
    assert.equal(run.messageState("q-1"), "cancelled");

    run.send("slow:5000 again", { messageId: "q-5" });
    await until(() => states(run, "q-5").includes("started"), "q-5 to start");
    run.send("will be dropped", { messageId: "q-6" });
    await run.close();
    assert.equal(run.messageState("q-6"), "discarded");
    assert.throws(() => run.send("too late", { messageId: "q-7" }), (error: Error & { code?: string }) => error.code === "conflict");
    assert.equal(run.messageState("q-7"), "refused");
    assert.equal(types(run, "message_state").find((event) => event.data.messageId === "q-7")!.data.reason, "conflict");
  } finally {
    await run.close();
  }
});

test("row 1785: a run on a shutting-down server refuses new messages with a distinguishable reason", { timeout: 60_000 }, async () => {
  const run = await startRun("slow:30 hi");
  try {
    run.beginShutdown();
    assert.throws(() => run.send("late", { messageId: "late-1" }), (error: Error & { code?: string; httpStatus?: number }) => error.code === "shutting_down" && error.httpStatus === 503);
    assert.equal(run.messageState("late-1"), "refused");
    assert.equal(types(run, "message_state").find((event) => event.data.messageId === "late-1")!.data.reason, "shutting_down");
    const manager = new ServeRunManager({ env: {}, workspaces: [dir], maxRuns: 2, version: "test" });
    manager.beginShutdown();
    await assert.rejects(manager.start({ agentId: "default", prompt: "x" }, { deviceId: "d", name: "n" }), (error: Error & { code?: string }) => error.code === "shutting_down");
  } finally {
    await run.close();
  }
});

test("row 1824: a resumed stream says when history was dropped; a re-initialized one redelivers pending approvals", { timeout: 60_000 }, async () => {
  const run = await startRun("ask the user");
  try {
    await until(() => run.summary().pendingApprovals.length === 1, "the approval request");
    const [pending] = run.summary().pendingApprovals;
    // Most recent events are still all there: nothing is truncated.
    assert.deepEqual(run.resumeNotices(0, false), []);
    const notices = run.resumeNotices(run.lastSeq, true);
    assert.deepEqual(notices.map((notice) => notice.type), ["run_state", "approval_requested"]);
    assert.equal(notices[1]!.data.approvalId, pending!.approvalId);
    assert.equal(notices[1]!.data.redelivered, true);
    assert.equal((notices[0]!.data.runningMessageIds as string[]).length, 1, "the state names the message the running turn answers");
    assert.equal(notices[0]!.data.status, "running");
    for (const notice of notices) assert.equal(notice.seq, run.lastSeq, "notices do not advance the log");

    // Flood the log past its bound: a client that last saw an early event is told.
    for (let index = 0; index < 5_100; index += 1) run.emit("agent_message_chunk", { text: "x" });
    const first = run.firstRetainedSeq;
    assert.ok(first > 10, `events were dropped (first retained ${first})`);
    const stale = run.resumeNotices(3, false);
    assert.equal(stale.length, 1);
    assert.equal(stale[0]!.type, "history_truncated");
    assert.deepEqual(stale[0]!.data, { requestedAfter: 3, firstAvailableSeq: first, missedEvents: first - 1 - 3 });
    assert.deepEqual(run.resumeNotices(first - 1, false), [], "a client that saw everything dropped is not told");
    // Answer it so the run can end.
    run.answer(pending!.approvalId, "allow");
    await until(() => run.summary().status === "idle", "the turn to end");
  } finally {
    await run.close();
  }
});

// ---- Over HTTP with the SDK -------------------------------------------------------------

test("rows 1768 and 1824 over HTTP: the SDK sends ids, cancels a queued message, and a stream survives suspend and resume", { timeout: 120_000 }, async () => {
  const stateDir = join(dir, "serve-state");
  const store = new DevicesStore(stateDir);
  const auth = new ServeAuthenticator(store);
  const ownerToken = await store.ensureOwnerToken();
  const run = await startRun("ask first");
  const runs = { get: (id: string) => (id === run.id ? run : (() => { throw Object.assign(new Error("none"), { code: "not_found" }); })()), list: () => [run.summary()], liveCount: () => 1, beginShutdown: () => undefined } as unknown as ServeRunManager;
  let port = 0;
  const api = new ServeApi({ auth, runs, sidecars: { list: () => [], logs: () => [], restart: async () => undefined }, env: {}, workspaces: [dir], version: "test", streamRecheckMs: 60_000 });
  const http = createServeHttpServer({ api, auth, port: () => port });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  port = (http.address() as AddressInfo).port;
  const client = new OrvletServeClient({ url: `http://127.0.0.1:${port}`, token: ownerToken });
  try {
    const grant = (await auth.issueGrant(run.id, (await auth.authenticate(ownerToken, "127.0.0.1")).deviceId));
    await until(() => run.summary().pendingApprovals.length === 1, "the approval request");

    // Row 1768: ids and states over the API.
    const queued = await client.send(run.id, "second", grant, { messageId: "sdk-2" });
    assert.deepEqual({ ...queued, run: undefined }, { accepted: true, messageId: "sdk-2", state: "queued", run: undefined });
    const third = await client.send(run.id, "third", grant);
    assert.match(third.messageId, /^msg_/u);
    assert.deepEqual((await client.run(run.id)).queuedMessageIds, ["sdk-2", third.messageId]);
    const cancelled = await client.cancelMessage(run.id, third.messageId, grant);
    assert.equal(cancelled.state, "cancelled");
    await assert.rejects(client.cancelMessage(run.id, third.messageId, grant), (error: unknown) => error instanceof OrvletServeError && error.status === 409);
    await assert.rejects(client.send(run.id, "dup", grant, { messageId: "sdk-2" }), (error: unknown) => error instanceof OrvletServeError && error.status === 409);

    // Row 1824: read some events, suspend, let events happen, resume, get the approval again.
    const stream = client.stream(run.id, { retryMs: 50 });
    const seen: ServeEvent[] = [];
    const reader = (async () => {
      for await (const event of stream) {
        seen.push(event);
        if (event.type === "approval_requested" && event.data.redelivered === true) return;
      }
    })();
    await until(() => seen.some((event) => event.type === "approval_requested"), "the first approval event on the stream");
    const originalApprovals = seen.filter((event) => event.type === "approval_requested").length;
    stream.suspend();
    assert.equal(stream.isSuspended, true);
    const suspendedAt = stream.lastSeq;
    // While it is suspended the run goes on and the approval is still pending.
    run.emit("agent_message_chunk", { text: "while suspended" });
    assert.equal(run.summary().pendingApprovals.length, 1);
    stream.resume();
    await reader;
    const afterResume = seen.filter((event) => event.seq > suspendedAt || event.type === "approval_requested");
    assert.ok(afterResume.some((event) => event.type === "agent_message_chunk" && event.data.text === "while suspended"), "the event produced while suspended was caught up");
    assert.ok(seen.some((event) => event.type === "run_state"), "re-initialized: the run state is sent again");
    const redelivered = seen.filter((event) => event.type === "approval_requested" && event.data.redelivered === true);
    assert.equal(redelivered.length, 1, "the pending approval is delivered again");
    assert.equal(seen.filter((event) => event.type === "approval_requested").length, originalApprovals + 1);
    assert.ok(stream.lastSeq >= run.lastSeq - 1);
    stream.stop();

    // The JSON listing carries the same notices.
    const listing = (await (await fetch(`http://127.0.0.1:${port}/v1/runs/${run.id}/events?after=${run.lastSeq}&reinit=1`, { headers: { authorization: `Bearer ${ownerToken}` } })).json()) as { events: unknown[]; notices: ServeEvent[] };
    assert.deepEqual(listing.notices.map((notice) => notice.type), ["run_state", "approval_requested"]);

    // Answering through the API finishes the turn; the queued message runs and the run goes idle.
    const approval = run.summary().pendingApprovals[0]!;
    await client.approve(run.id, approval.approvalId, "allow", grant);
    await until(() => run.summary().status === "idle" && run.messageState("sdk-2") === "completed", "the queued message to complete");
    // Interrupt with cancelQueued through the API on a new long turn.
    await client.send(run.id, "slow:5000 long", grant, { messageId: "sdk-long" });
    await until(() => run.messageState("sdk-long") === "started", "the long turn");
    await client.send(run.id, "queued behind", grant, { messageId: "sdk-behind" });
    await client.cancel(run.id, grant, { cancelQueued: true });
    await until(() => run.messageState("sdk-long") === "cancelled", "the long turn to be interrupted");
    assert.equal(run.messageState("sdk-behind"), "cancelled");
    assert.equal(types(run, "turn_end").at(-1)!.data.terminalReason, "interrupted");
  } finally {
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
    await run.close();
  }
});

test("row 1785 over HTTP: a server that is shutting down answers 503 shutting_down", { timeout: 60_000 }, async () => {
  const store = new DevicesStore(join(dir, "serve-state-2"));
  const auth = new ServeAuthenticator(store);
  const ownerToken = await store.ensureOwnerToken();
  const manager = new ServeRunManager({ env: {}, workspaces: [dir], maxRuns: 2, version: "test" });
  let port = 0;
  const api = new ServeApi({ auth, runs: manager, sidecars: { list: () => [], logs: () => [], restart: async () => undefined }, env: {}, workspaces: [dir], version: "test" });
  const http = createServeHttpServer({ api, auth, port: () => port });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  port = (http.address() as AddressInfo).port;
  const client = new OrvletServeClient({ url: `http://127.0.0.1:${port}`, token: ownerToken });
  try {
    manager.beginShutdown();
    await assert.rejects(client.startRun("default", { prompt: "hello", cwd: dir }), (error: unknown) => error instanceof OrvletServeError && error.status === 503 && error.code === "shutting_down");
  } finally {
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  }
});
