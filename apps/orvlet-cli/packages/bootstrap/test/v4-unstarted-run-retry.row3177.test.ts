// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-unstarted-run-retry.row3177.test.ts
// specs/interrupted-turns.md, "Accepted runs that never started (row 3177)", through real agent
// processes over stdio, a real SQLite session store and a scripted model on 127.0.0.1.
//
// The kill point: with ORVLET_HOST_WORKTREE_READINESS=1 the agent asks its Host for the workspace
// readiness after the message is durably admitted and before its turn starts. The fake Host holds
// that request, and the agent's process group is SIGKILLed while it waits. No test hook exists in
// the agent for this.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { registerTaskStoreConnectionAdmission } from "@orvlet/shared/node";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost, requestText, startScriptedModel, type ModelResponder, type ScriptedModel } from "./v4-host-harness.ts";

const READINESS = "interaction/worktreeReadiness";
const RETRY_ENTRY = "runtime/admission_retry";
// Condition-based waits with generous bounds: a loaded machine starts a tsx child slowly.
const WAIT_MS = 60_000;
const TEST_MS = 300_000;

interface Agent {
  host: FakeHost;
  child: ChildProcess;
  /** Hold the readiness request: the next message stays between admission and start. */
  holdReadiness(): void;
  kill(): Promise<void>;
}

interface World {
  home: AcpHome;
  model: ScriptedModel;
  agents: Agent[];
  start(): Agent;
  inputs(): Array<{ id: string; status: string; reason: string | null; delivery: string }>;
  markers(): string[];
  /** Messages of the task whose turn started (their input was promoted into the transcript). */
  started(sessionId: string): number;
}

async function world(t: test.TestContext, responder: ModelResponder): Promise<World> {
  const model = await startScriptedModel(responder);
  const home = await createAcpHome(model.port);
  home.env.ORVLET_HOST_WORKTREE_READINESS = "1";
  const agents: Agent[] = [];
  const read = <T>(sql: string, ...params: string[]): T[] => {
    const db = new DatabaseSync(home.env.ORVLET_SESSION_DB_PATH!, { readOnly: true });
    try {
      return db.prepare(sql).all(...params).map((row) => ({ ...row })) as T[];
    } finally {
      db.close();
    }
  };
  const self: World = {
    home,
    model,
    agents,
    start: () => {
      const tsx = fileURLToPath(new URL("../../../../../node_modules/.bin/tsx", import.meta.url));
      const fixture = fileURLToPath(new URL("./v4-stdio-agent-fixture.ts", import.meta.url));
      const child = spawn(tsx, [fixture], { cwd: home.workspace, env: home.env, stdio: ["pipe", "pipe", "ignore"], detached: true });
      const host = new FakeHost();
      host.serverResponders.set(READINESS, () => ({ readiness: null }));
      host.input.pipe(child.stdin!);
      child.stdout!.pipe(host.output);
      let exited = false;
      void once(child, "exit").then(() => (exited = true));
      const agent: Agent = {
        host,
        child,
        holdReadiness: () => host.heldServerRequestMethods.add(READINESS),
        kill: async () => {
          if (exited) return;
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
          await once(child, "exit").catch(() => undefined);
        },
      };
      agents.push(agent);
      return agent;
    },
    inputs: () => read("select id, status, status_reason as reason, delivery from session_input order by admitted_sequence"),
    markers: () => read<{ id: string }>("select id from session_entry where type = ?", RETRY_ENTRY).map((row) => row.id),
    started: (sessionId) =>
      read<{ n: number }>("select count(*) as n from session_input where session_id = ? and status = 'promoted'", sessionId)[0]?.n ?? 0,
  };
  t.after(async () => {
    for (const agent of agents) await agent.kill();
    await model.close();
    await home.cleanup();
  });
  return self;
}

/** A command with the generous bound: the harness default of 15 s is too short on a loaded machine. */
async function command(host: FakeHost, type: string, sessionId: string | null, payload: Record<string, unknown>) {
  const response = await host.call(
    "v4/command",
    { commandId: randomUUID(), clientId: host.clientId, sessionId, type, payload, issuedAt: Date.now() },
    WAIT_MS,
  );
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Record<string, unknown>;
}

function subscribeParams(sessionId: string) {
  return { topic: `conversation/${sessionId}`, connectionId: `test-connection-${randomUUID()}`, clientMode: "desktop-continuous" };
}

async function subscribe(host: FakeHost, sessionId: string): Promise<void> {
  const subscribed = await host.call("v4/conversation/subscribe", subscribeParams(sessionId), WAIT_MS);
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
}

function envelope(sessionId: string, text: string, commandId = randomUUID()) {
  return { commandId, clientId: "client-row3177", sessionId, type: "sendText", payload: { text }, issuedAt: Date.now() };
}

/** A new task with one finished turn, so the killed message is not the task's first input. */
async function taskWithHistory(world: World, agent: Agent): Promise<string> {
  const created = await command(agent.host, "createSession", null, { workspaceId: world.home.workspace, config: { mode: "yolo" } });
  assert.equal(created.status, "accepted", JSON.stringify(created));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await subscribe(agent.host, sessionId);
  const first = await command(agent.host, "sendText", sessionId, { text: "Earlier message [[EARLIER]]" });
  assert.equal(first.status, "accepted", JSON.stringify(first));
  await agent.host.waitForAnswer(sessionId, "Answer 1", WAIT_MS);
  return sessionId;
}

/** Sends a message, waits until it is durably admitted and held before its start, then kills the agent. */
async function killBetweenAdmissionAndStart(world: World, agent: Agent, sessionId: string, text: string): Promise<string> {
  agent.holdReadiness();
  const held = agent.host.serverRequests.filter((request) => request.method === READINESS).length;
  const command = envelope(sessionId, text);
  // The response never arrives: the agent dies while the command is being executed.
  void agent.host.call("v4/command", command, WAIT_MS).catch(() => undefined);
  await agent.host.waitFor(
    () =>
      agent.host.serverRequests.filter((request) => request.method === READINESS).length > held &&
      world.inputs().some((input) => input.id === `queue_${command.commandId}` && input.status === "admitted"),
    WAIT_MS,
    "the message to be admitted and held before its start",
  );
  await agent.kill();
  return command.commandId;
}

function interruption(host: FakeHost, sessionId: string): unknown {
  let value: unknown;
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as Record<string, unknown> | undefined;
    if (payload.kind === "snapshot" && snapshot && "interruption" in snapshot) value = snapshot.interruption;
    for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
      const patch = (delta as { patch?: Record<string, unknown> }).patch;
      if (delta.op === "state.updated" && patch && "interruption" in patch) value = patch.interruption;
    }
  }
  return value;
}

async function query(host: FakeHost, sessionId: string, commandId: string): Promise<Record<string, unknown> | "unknown"> {
  const response = await host.call("v4/commands/query", { commands: [{ sessionId, commandId }] }, WAIT_MS);
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return (response.result as { results: Array<{ result: Record<string, unknown> | "unknown" }> }).results[0]!.result;
}

const turnsWith = (world: World, marker: string) => world.model.turnRequests.filter((body) => requestText(body).includes(marker));

test("a message accepted and killed before its start is retried exactly once", { timeout: TEST_MS }, async (t) => {
  const w = await world(t, (_body, index) => ({ text: `Answer ${index + 1}` }));
  const first = w.start();
  const sessionId = await taskWithHistory(w, first);
  const commandId = await killBetweenAdmissionAndStart(w, first, sessionId, "Run this once [[UNSTARTED]]");

  assert.equal(turnsWith(w, "[[UNSTARTED]]").length, 0, "the model never saw the message");
  assert.deepEqual(w.inputs().find((input) => input.id === `queue_${commandId}`), {
    id: `queue_${commandId}`,
    status: "admitted",
    reason: null,
    delivery: "startNow",
  });
  assert.equal(w.started(sessionId), 1, "only the earlier message started");
  assert.deepEqual(w.markers(), []);

  // The next agent that owns the task retries it on resume, without any client action.
  const second = w.start();
  await subscribe(second.host, sessionId);
  await second.host.waitForAnswer(sessionId, "Answer 2", WAIT_MS);
  assert.equal(turnsWith(w, "[[UNSTARTED]]").length, 1, "the message ran once");
  assert.deepEqual(w.markers(), [`admission-retry:${sessionId}:queue_${commandId}`]);
  assert.equal(w.inputs().find((input) => input.id === `queue_${commandId}`)?.status, "promoted");
  assert.equal(w.started(sessionId), 2);
  const rows = second.host.rows(sessionId).filter((row) => row.kind === "userInput" && row.sourceCommandId === commandId);
  assert.equal(rows.length, 1, "one user row carries the original command id");
  const answered = await query(second.host, sessionId, commandId);
  assert.notEqual(answered, "unknown");
  assert.ok(["accepted", "duplicate"].includes(String((answered as { status: string }).status)), JSON.stringify(answered));
  // A second copy of the command is a duplicate, never a second run.
  const copy = await second.host.call("v4/command", envelope(sessionId, "Run this once [[UNSTARTED]]", commandId), WAIT_MS);
  assert.equal((copy.result as { status: string }).status, "duplicate", JSON.stringify(copy));
  await second.kill();

  // A later restart finds a started run: nothing is retried or re-run.
  const third = w.start();
  await subscribe(third.host, sessionId);
  await third.host.waitFor(() => third.host.control(sessionId) !== undefined, WAIT_MS, "the snapshot");
  await new Promise((done) => setTimeout(done, 750));
  assert.equal(turnsWith(w, "[[UNSTARTED]]").length, 1);
  assert.equal(w.model.turnRequests.length, 2);
  assert.equal(w.markers().length, 1);
});

test("the first message of a new task, killed before its start, is retried exactly once", { timeout: TEST_MS }, async (t) => {
  const w = await world(t, (_body, index) => ({ text: `Answer ${index + 1}` }));
  const first = w.start();
  first.holdReadiness();
  // The desktop sends a new task's first message with the command that creates the task.
  const commandId = randomUUID();
  void first.host
    .call(
      "v4/command",
      {
        commandId,
        clientId: "client-row3177",
        sessionId: null,
        type: "createSession",
        payload: { workspaceId: w.home.workspace, config: { mode: "yolo" }, firstInput: { text: "First message [[FIRST-INPUT]]" } },
        issuedAt: Date.now(),
      },
      WAIT_MS,
    )
    .catch(() => undefined);
  await first.host.waitFor(
    () =>
      first.host.serverRequests.some((request) => request.method === READINESS) &&
      w.inputs().some((input) => input.id === `queue_${commandId}` && input.status === "admitted"),
    WAIT_MS,
    "the first message to be admitted and held before its start",
  );
  await first.kill();
  assert.equal(turnsWith(w, "[[FIRST-INPUT]]").length, 0);
  const db = new DatabaseSync(w.home.env.ORVLET_SESSION_DB_PATH!, { readOnly: true });
  let sessionId: string;
  try {
    sessionId = String((db.prepare("select session_id as id from session_input where id = ?").get(`queue_${commandId}`) as { id: string }).id);
  } finally {
    db.close();
  }

  // Before the task is loaded, the command that created it is answered accepted, not unknown or discarded.
  const second = w.start();
  const pending = (await second.host.call("v4/commands/query", { commands: [{ sessionId: null, commandId }] }, WAIT_MS)).result as {
    results: Array<{ result: { status: string; result?: { type: string; sessionId?: string } } }>;
  };
  assert.equal(pending.results[0]!.result.status, "accepted", JSON.stringify(pending));
  assert.deepEqual(pending.results[0]!.result.result, { type: "createSession", sessionId });
  assert.equal(w.inputs().find((input) => input.id === `queue_${commandId}`)?.status, "admitted", "the query did not discard it");

  await subscribe(second.host, sessionId);
  await second.host.waitForAnswer(sessionId, "Answer 1", WAIT_MS);
  assert.equal(turnsWith(w, "[[FIRST-INPUT]]").length, 1, "the first message ran once");
  assert.deepEqual(w.markers(), [`admission-retry:${sessionId}:queue_${commandId}`]);
  assert.equal(w.inputs().find((input) => input.id === `queue_${commandId}`)?.status, "promoted");
  // The creating command still answers for the task it created.
  const after = (await second.host.call("v4/commands/query", { commands: [{ sessionId: null, commandId }] }, WAIT_MS)).result as {
    results: Array<{ result: { status: string; result?: { type: string; sessionId?: string } } }>;
  };
  assert.equal(after.results[0]!.result.status, "accepted", JSON.stringify(after));
  assert.deepEqual(after.results[0]!.result.result, { type: "createSession", sessionId });
  await second.kill();

  const third = w.start();
  await subscribe(third.host, sessionId);
  await third.host.waitFor(() => third.host.control(sessionId) !== undefined, WAIT_MS, "the snapshot");
  await new Promise((done) => setTimeout(done, 750));
  assert.equal(w.model.turnRequests.length, 1, "nothing is run again");
});

test("a message whose turn started is never silently re-run", { timeout: TEST_MS }, async (t) => {
  // The second turn's model request is never answered while the agent lives: the turn has started
  // and is running when the agent is killed. Released at the end so no request is left open.
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  t.after(() => release());
  const w = await world(t, async (_body, index) => {
    if (index === 1) await released;
    return { text: `Answer ${index + 1}` };
  });
  const first = w.start();
  const sessionId = await taskWithHistory(w, first);
  const command = envelope(sessionId, "Started work [[STARTED]]");
  const accepted = await first.host.call("v4/command", command, WAIT_MS);
  assert.equal((accepted.result as { status: string }).status, "accepted", JSON.stringify(accepted));
  await first.host.waitFor(() => turnsWith(w, "[[STARTED]]").length === 1, WAIT_MS, "the model request of the started turn");
  await first.host.waitFor(
    () => w.inputs().find((input) => input.id === `queue_${command.commandId}`)?.status === "promoted",
    WAIT_MS,
    "the promotion of the started message",
  );
  await first.kill();

  const second = w.start();
  await subscribe(second.host, sessionId);
  await second.host.waitFor(() => interruption(second.host, sessionId) != null, WAIT_MS, "the Interrupted state");
  await new Promise((done) => setTimeout(done, 750));
  assert.equal(turnsWith(w, "[[STARTED]]").length, 1, "no second model request without Resume");
  assert.equal(w.model.turnRequests.length, 2);
  assert.deepEqual(w.markers(), [], "a started run spends no retry");
  assert.equal(w.started(sessionId), 2);
});

test("a retry killed again before its start is not retried a second time", { timeout: TEST_MS }, async (t) => {
  const w = await world(t, (_body, index) => ({ text: `Answer ${index + 1}` }));
  const first = w.start();
  const sessionId = await taskWithHistory(w, first);
  const commandId = await killBetweenAdmissionAndStart(w, first, sessionId, "Twice unlucky [[TWICE]]");

  // The second agent claims the retry and is killed at the same point of the retried command.
  const second = w.start();
  second.holdReadiness();
  void second.host.call("v4/conversation/subscribe", subscribeParams(sessionId), WAIT_MS).catch(() => undefined);
  await second.host.waitFor(
    () => second.host.serverRequests.some((request) => request.method === READINESS) && w.markers().length === 1,
    WAIT_MS,
    "the retried command to be held before its start",
  );
  assert.equal(w.inputs().find((input) => input.id === `queue_${commandId}`)?.status, "admitted");
  await second.kill();
  assert.equal(turnsWith(w, "[[TWICE]]").length, 0);

  // The third agent finds the marker: no retry, and the loss is visible to the client.
  const third = w.start();
  await subscribe(third.host, sessionId);
  await third.host.waitFor(() => third.host.control(sessionId) !== undefined, WAIT_MS, "the snapshot");
  await new Promise((done) => setTimeout(done, 750));
  assert.equal(turnsWith(w, "[[TWICE]]").length, 0, "never sent to the model");
  assert.equal(w.model.turnRequests.length, 1);
  assert.deepEqual(w.inputs().find((input) => input.id === `queue_${commandId}`), {
    id: `queue_${commandId}`,
    status: "discarded",
    reason: "session_resumed",
    delivery: "startNow",
  });
  assert.equal(w.markers().length, 1);
  const answered = (await query(third.host, sessionId, commandId)) as { status: string; reasonCode?: string; result?: unknown };
  assert.equal(answered.status, "failed", JSON.stringify(answered));
  assert.equal(answered.reasonCode, "fault.command.inputDiscardedOnRestart");
  assert.deepEqual(answered.result, { type: "inputDisposition", delivery: "startNow" });
});

test("a message sent right after the restart runs behind the retried one", { timeout: TEST_MS }, async (t) => {
  // The retried turn answers slowly, so the later message arrives while it runs.
  const w = await world(t, (_body, index) =>
    index === 1 ? { text: "Slow", streamDelaysMs: [0, 400, 400, 400] } : { text: `Answer ${index + 1}` },
  );
  const first = w.start();
  const sessionId = await taskWithHistory(w, first);
  const commandId = await killBetweenAdmissionAndStart(w, first, sessionId, "First in line [[FIRST]]");

  const second = w.start();
  // Subscribe and the new message are written back to back, before the agent has resumed the task.
  const subscribed = second.host.call("v4/conversation/subscribe", subscribeParams(sessionId), WAIT_MS);
  const later = envelope(sessionId, "Second in line [[SECOND]]");
  const laterAck = second.host.call("v4/command", later, WAIT_MS);
  assert.equal((await subscribed).error, undefined);
  assert.equal(((await laterAck).result as { status: string }).status, "accepted");
  const userRows = () =>
    second.host
      .rows(sessionId)
      .filter((row) => row.kind === "userInput")
      .map((row) => row.sourceCommandId);
  // Both messages are in the transcript and the later one's turn has finished.
  await second.host.waitFor(
    () =>
      turnsWith(w, "[[SECOND]]").length >= 1 &&
      userRows().includes(later.commandId) &&
      w.inputs().find((input) => input.id === `queue_${later.commandId}`)?.status === "promoted" &&
      second.host.control(sessionId)?.phase !== "running",
    WAIT_MS,
    "both messages to run",
  );

  const firstIndex = w.model.turnRequests.findIndex((body) => requestText(body).includes("[[FIRST]]"));
  const secondIndex = w.model.turnRequests.findIndex((body) => requestText(body).includes("[[SECOND]]"));
  assert.equal(firstIndex, 1, "the retried message is the first request after the restart");
  assert.ok(secondIndex > firstIndex, "the later message reaches the model after it");
  assert.equal(requestText(w.model.turnRequests[firstIndex]!).includes("[[SECOND]]"), false);
  assert.deepEqual(userRows().slice(-2), [commandId, later.commandId], "the transcript keeps the admission order");
  assert.equal(turnsWith(w, "[[FIRST]]").length >= 1 && w.markers().length === 1, true);
});

test("a superseded run is never resurrected, and the loss is visible", { timeout: TEST_MS }, async (t) => {
  const w = await world(t, (_body, index) => ({ text: `Answer ${index + 1}` }));
  const first = w.start();
  const sessionId = await taskWithHistory(w, first);
  const commandId = await killBetweenAdmissionAndStart(w, first, sessionId, "Old branch [[STALE]]");

  // The conversation moved to a later branch generation while no agent held the task (as a rewind
  // does): the run belongs to the earlier branch.
  const db = new DatabaseSync(w.home.env.ORVLET_SESSION_DB_PATH!);
  const admission = registerTaskStoreConnectionAdmission(db);
  try {
    const row = db.prepare("select revert from session where id = ?").get(sessionId) as { revert: string | null };
    const revert = row.revert ? (JSON.parse(row.revert) as Record<string, unknown>) : {};
    db.prepare("update session set revert = ? where id = ?").run(
      JSON.stringify({ ...revert, branchGeneration: Number(revert.branchGeneration ?? 0) + 1 }),
      sessionId,
    );
  } finally {
    admission.release();
    db.close();
  }

  const second = w.start();
  await subscribe(second.host, sessionId);
  await second.host.waitFor(() => second.host.control(sessionId) !== undefined, WAIT_MS, "the snapshot");
  await new Promise((done) => setTimeout(done, 750));
  assert.equal(turnsWith(w, "[[STALE]]").length, 0, "never sent to the model");
  assert.deepEqual(w.markers(), [], "a superseded run spends no retry");
  assert.equal(w.inputs().find((input) => input.id === `queue_${commandId}`)?.status, "discarded");
  const answered = (await query(second.host, sessionId, commandId)) as { status: string; reasonCode?: string };
  assert.equal(answered.status, "failed", JSON.stringify(answered));
  assert.equal(answered.reasonCode, "fault.command.inputDiscardedOnRestart");
});
