// Herd socket API (specs/herd.md, "Socket API"): token handshake, private files, herdr-shaped results,
// explicit reports, waiting and pushed status events, against a scripted pane backend.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startHerdSocketServer } from "../packages/services/src/herd/adapters/herdSocketServer.ts";
import { scriptedBackend } from "./fixtures/herd-scripted-backend.ts";

function client(socketPath: string) {
  const socket: Socket = createConnection(socketPath);
  const lines: Array<Record<string, unknown>> = [];
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      lines.push(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  });
  let next = 1;
  const waitFor = async (predicate: (line: Record<string, unknown>) => boolean, attempts = 200) => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const found = lines.find(predicate);
      if (found) return found;
      // A request abandoned on a closed socket stops polling instead of outliving the test.
      if (socket.destroyed) throw new Error("the socket closed before a matching line arrived");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`no matching line in ${JSON.stringify(lines).slice(-600)}`);
  };
  return {
    socket,
    lines,
    waitFor,
    async request(method: string, params: Record<string, unknown> = {}) {
      const id = `r${next++}`;
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
      return waitFor((line) => line.id === id);
    },
  };
}

async function createSocketFolder() {
  const base = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  const root = await mkdtemp(join(base, "orvlet-herd-"));
  return {
    folder: join(root, "herd"),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test("the Herd socket requires the token and answers in herdr's shapes", async (t) => {
  const { folder, cleanup } = await createSocketFolder();
  const { backend, sent, reports, setStatus } = scriptedBackend();
  const server = await startHerdSocketServer({ folder, backend, name: "herd-test" });
  t.after(async () => {
    await server.close();
    await cleanup();
  });
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(server.tokenPath)).mode & 0o777, 0o600);
  assert.equal((await stat(server.socketPath)).mode & 0o777, 0o600);
  const token = (await readFile(server.tokenPath, "utf8")).trim();

  const intruder = client(server.socketPath);
  const refused = await intruder.request("pane.list");
  assert.equal((refused.error as { code: string }).code, "unauthorized");
  intruder.socket.destroy();

  const api = client(server.socketPath);
  t.after(() => api.socket.destroy());
  assert.equal(((await api.request("hello", { token })).result as { type: string }).type, "hello");
  const panes = (
    (await api.request("pane.list")).result as { panes: Array<Record<string, unknown>> }
  ).panes;
  assert.deepEqual(
    panes.map((pane) => [pane.pane_id, pane.agent ?? null, pane.agent_status]),
    [
      ["w1:p3", "claude", "working"],
      ["w1:p4", null, "unknown"],
    ],
  );
  assert.equal(
    ((await api.request("agent.list")).result as { agents: unknown[] }).agents.length,
    1,
  );
  const read = (await api.request("pane.read", { pane_id: "w1:p3", lines: 9_999 })).result as {
    read: { text: string };
  };
  assert.equal(read.read.text, "output of 3 (500)");
  await api.request("agent.prompt", { target: "w1:p3", text: "review the diff" });
  await api.request("pane.send_text", { pane_id: "w1:p4", text: "ls\n" });
  assert.deepEqual(sent, [
    ["3", "review the diff\n"],
    ["4", "ls\n"],
  ]);
  const tooLong = await api.request("pane.send_text", {
    pane_id: "w1:p4",
    text: "x".repeat(2_001),
  });
  assert.equal((tooLong.error as { code: string }).code, "invalid_params");
  assert.equal(
    ((await api.request("pane.read", { pane_id: "w9:p9" })).error as { code: string }).code,
    "not_found",
  );

  await api.request("pane.report_agent", {
    pane_id: "w1:p4",
    source: "custom:test",
    agent: "bot",
    state: "blocked",
    message: "needs input",
  });
  assert.equal(reports[0]?.[0], "4");
  assert.equal(reports[0]?.[1].state, "blocked");
  const badReport = await api.request("pane.report_agent", {
    pane_id: "w1:p4",
    source: "x",
    agent: "bot",
    state: "done",
  });
  assert.equal(
    (badReport.error as { code: string }).code,
    "invalid_params",
    "done is derived, never reported",
  );

  const events = client(server.socketPath);
  t.after(() => events.socket.destroy());
  await events.request("hello", { token });
  await events.request("events.subscribe", {
    subscriptions: [{ type: "pane.agent_status_changed", pane_id: "w1:p3" }],
  });
  const waiting = api.request("agent.wait", {
    target: "w1:p3",
    until: ["done"],
    timeout_ms: 5_000,
  });
  setStatus("3", "done");
  const event = await events.waitFor((line) => line.event === "pane.agent_status_changed");
  assert.deepEqual(event.data, { pane_id: "w1:p3", agent: "claude", agent_status: "done" });
  const matched = (await waiting).result as {
    type: string;
    event: { data: { agent_status: string } };
  };
  assert.equal(matched.type, "wait_matched");
  assert.equal(matched.event.data.agent_status, "done");
});

test("events.subscribe diffs its first live sample against baseline and acknowledges first", async (t) => {
  const { folder, cleanup } = await createSocketFolder();
  const { backend, setStatus } = scriptedBackend();
  const originalPanes = backend.panes;
  let markBaselineStarted!: () => void;
  let finishBaseline!: () => void;
  const baselineStarted = new Promise<void>((resolve) => (markBaselineStarted = resolve));
  const baselineGate = new Promise<void>((resolve) => (finishBaseline = resolve));
  let admissionStarted = false;
  backend.panes = async () => {
    if (!admissionStarted) return originalPanes();
    markBaselineStarted();
    await baselineGate;
    return originalPanes();
  };
  const server = await startHerdSocketServer({ folder, backend, name: "herd-admission" });
  admissionStarted = true;
  t.after(async () => {
    await server.close();
    await cleanup();
  });
  const token = (await readFile(server.tokenPath, "utf8")).trim();
  const events = client(server.socketPath);
  t.after(() => events.socket.destroy());
  await events.request("hello", { token });

  const subscription = events.request("events.subscribe", {
    subscriptions: [{ type: "pane.agent_status_changed", pane_id: "w1:p3" }],
  });
  await baselineStarted;
  setStatus("3", "blocked");
  finishBaseline();

  const acknowledgement = await subscription;
  assert.equal((acknowledgement.result as { type: string }).type, "subscription_started");
  const event = await events.waitFor((line) => line.event === "pane.agent_status_changed");
  assert.deepEqual(event.data, { pane_id: "w1:p3", agent: "claude", agent_status: "blocked" });
  assert.ok(
    events.lines.indexOf(acknowledgement) < events.lines.indexOf(event),
    "the subscription acknowledgement precedes changes observed during admission",
  );
});

test("agent.wait returns matching snapshots immediately and disposes a synchronous watch match", async (t) => {
  const { folder, cleanup } = await createSocketFolder();
  const { backend, setStatus } = scriptedBackend();
  const watch = backend.watch;
  let watchCount = 0;
  let disposeCount = 0;
  let waiterAdmission = false;
  backend.watch = (listener) => {
    watchCount += 1;
    const dispose = watch(listener);
    if (waiterAdmission) setStatus("3", "blocked");
    return () => {
      disposeCount += 1;
      dispose();
    };
  };
  const server = await startHerdSocketServer({ folder, backend, name: "herd-wait" });
  waiterAdmission = true;
  watchCount = 0;
  t.after(async () => {
    await server.close();
    await cleanup();
  });
  const token = (await readFile(server.tokenPath, "utf8")).trim();
  const api = client(server.socketPath);
  t.after(() => api.socket.destroy());
  await api.request("hello", { token });

  const immediate = (
    await api.request("agent.wait", {
      target: "w1:p3",
      until: ["working"],
      timeout_ms: 1_000,
    })
  ).result as { type: string; event: { data: { agent_status: string } } };
  assert.equal(immediate.type, "wait_matched");
  assert.equal(immediate.event.data.agent_status, "working");
  assert.equal(watchCount, 0, "an already-matching sample does not allocate a subscription");

  setStatus("3", "idle");
  const asynchronous = (
    await api.request("agent.wait", {
      target: "w1:p3",
      until: ["blocked"],
      timeout_ms: 1_000,
    })
  ).result as { type: string; event: { data: { agent_status: string } } };
  assert.equal(asynchronous.type, "wait_matched");
  assert.equal(asynchronous.event.data.agent_status, "blocked");
  assert.equal(watchCount, 1);
  assert.equal(disposeCount, 1, "a synchronous callback match disposes after watch returns");
});

test("agent.wait timeout bounds a pending sample and connection close disposes an active watch", async (t) => {
  const { folder, cleanup } = await createSocketFolder();
  const { backend } = scriptedBackend();
  const originalPanes = backend.panes;
  let markBaselineStarted!: () => void;
  let finishBaseline!: () => void;
  const baselineStarted = new Promise<void>((resolve) => (markBaselineStarted = resolve));
  const baselineGate = new Promise<void>((resolve) => (finishBaseline = resolve));
  let watchCount = 0;
  let disposeCount = 0;
  const originalWatch = backend.watch;
  let admissionStarted = false;
  backend.panes = async () => {
    if (!admissionStarted) return originalPanes();
    markBaselineStarted();
    await baselineGate;
    return originalPanes();
  };
  backend.watch = (listener) => {
    watchCount += 1;
    const dispose = originalWatch(listener);
    return () => {
      disposeCount += 1;
      dispose();
    };
  };
  const server = await startHerdSocketServer({ folder, backend, name: "herd-wait-close" });
  admissionStarted = true;
  watchCount = 0;
  t.after(async () => {
    await server.close();
    await cleanup();
  });
  const token = (await readFile(server.tokenPath, "utf8")).trim();
  const api = client(server.socketPath);
  t.after(() => api.socket.destroy());
  await api.request("hello", { token });

  const timedOut = api.request("agent.wait", {
    target: "w1:p3",
    until: ["done"],
    timeout_ms: 20,
  });
  await baselineStarted;
  const timeoutResult = await timedOut;
  assert.equal((timeoutResult.error as { code: string }).code, "timeout");
  finishBaseline();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(watchCount, 0, "a late initial sample cannot install an expired wait");

  backend.panes = originalPanes;
  const aborted = api.request("agent.wait", {
    target: "w1:p3",
    until: ["done"],
    timeout_ms: 5_000,
  });
  void aborted.catch(() => undefined);
  for (let attempt = 0; attempt < 100 && watchCount === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(watchCount, 1, "the wait is following status changes");
  const closed = new Promise<void>((resolve) => api.socket.once("close", () => resolve()));
  api.socket.destroy();
  await closed;
  assert.equal(disposeCount, 1, "disconnect aborts and disposes the active waiter");
});

test("an aborted events.subscribe releases its slot before a delayed baseline completes", async (t) => {
  const { folder, cleanup } = await createSocketFolder();
  const { backend } = scriptedBackend();
  const originalPanes = backend.panes;
  let markBaselineStarted!: () => void;
  let finishBaseline!: () => void;
  const baselineStarted = new Promise<void>((resolve) => (markBaselineStarted = resolve));
  const baselineGate = new Promise<void>((resolve) => (finishBaseline = resolve));
  let watchCount = 0;
  const originalWatch = backend.watch;
  let admissionStarted = false;
  backend.panes = async () => {
    if (!admissionStarted) return originalPanes();
    markBaselineStarted();
    await baselineGate;
    return originalPanes();
  };
  backend.watch = (listener) => {
    watchCount += 1;
    return originalWatch(listener);
  };
  const server = await startHerdSocketServer({ folder, backend, name: "herd-subscribe-abort" });
  admissionStarted = true;
  watchCount = 0;
  t.after(async () => {
    await server.close();
    await cleanup();
  });
  const token = (await readFile(server.tokenPath, "utf8")).trim();
  const aborted = client(server.socketPath);
  await aborted.request("hello", { token });
  const pending = aborted.request("events.subscribe", {
    subscriptions: [{ type: "pane.created" }],
  });
  void pending.catch(() => undefined);
  await baselineStarted;
  const closed = new Promise<void>((resolve) => aborted.socket.once("close", () => resolve()));
  aborted.socket.destroy();
  await closed;
  // Let the server observe the peer close before allowing the delayed baseline to resolve.
  await new Promise((resolve) => setTimeout(resolve, 25));
  finishBaseline();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    watchCount,
    0,
    "a disconnected subscriber never attaches after its baseline resolves",
  );

  backend.panes = originalPanes;
  const retry = client(server.socketPath);
  t.after(() => retry.socket.destroy());
  await retry.request("hello", { token });
  const ack = await retry.request("events.subscribe", {
    subscriptions: [{ type: "pane.created" }],
  });
  assert.equal((ack.result as { type: string }).type, "subscription_started");
  assert.equal(watchCount, 0, "subscriptions reuse the server producer rather than attaching another backend watch");
});

test("a subscriber that stops reading gets events_lost, is closed and can reconcile from a snapshot", async (t) => {
  const { folder, cleanup } = await createSocketFolder();
  const { backend, setStatus } = scriptedBackend();
  const server = await startHerdSocketServer({ folder, backend, name: "herd-lost" });
  t.after(async () => {
    await server.close();
    await cleanup();
  });
  const token = (await readFile(server.tokenPath, "utf8")).trim();
  const events = client(server.socketPath);
  t.after(() => events.socket.destroy());
  await events.request("hello", { token });
  await events.request("events.subscribe", {
    subscriptions: [{ type: "pane.agent_status_changed" }],
  });
  const closed = new Promise<void>((resolve) => events.socket.once("close", () => resolve()));
  events.socket.pause();
  // Far more than 1 MiB of status events while the subscriber reads nothing.
  for (let index = 0; index < 40_000; index += 1)
    setStatus("3", index % 2 === 0 ? "idle" : "working");
  events.socket.resume();
  const lost = await events.waitFor(
    (line) => (line.error as { code?: string } | undefined)?.code === "events_lost",
    3_000,
  );
  assert.equal(lost.id, "r2", "the loss names the subscription request");
  await closed;
  assert.equal(events.lines.at(-1), lost, "nothing follows the loss");

  const api = client(server.socketPath);
  t.after(() => api.socket.destroy());
  await api.request("hello", { token });
  const snapshot = (await api.request("api.snapshot")).result as {
    snapshot: { panes: Array<{ pane_id: string; agent_status: string }> };
  };
  assert.equal(
    snapshot.snapshot.panes.find((pane) => pane.pane_id === "w1:p3")?.agent_status,
    "working",
  );
});

test("a refused first line closes the connection; files of ended Hosts are removed; ids must match", async (t) => {
  const { folder, cleanup } = await createSocketFolder();
  const { mkdir: makeDir, writeFile: write, readdir: list } = await import("node:fs/promises");
  await makeDir(folder, { recursive: true });
  // A pid far above any pid_max stands for a Host that is gone.
  await write(join(folder, "herd-999999999.sock"), "");
  await write(join(folder, "herd-999999999.token"), "old\n");
  const { backend } = scriptedBackend();
  const server = await startHerdSocketServer({ folder, backend, name: "herd-refuse" });
  t.after(async () => {
    await server.close();
    await cleanup();
  });
  assert.deepEqual((await list(folder)).sort(), ["herd-refuse.sock", "herd-refuse.token"]);
  const token = (await readFile(server.tokenPath, "utf8")).trim();

  const intruder = client(server.socketPath);
  const closed = new Promise<void>((resolve) => intruder.socket.once("close", () => resolve()));
  intruder.socket.write(`${JSON.stringify({ id: "a", method: "pane.list", params: {} })}\n`);
  intruder.socket.write(
    `${JSON.stringify({ id: "b", method: "hello", params: { token } })}\n${JSON.stringify({ id: "c", method: "pane.list", params: {} })}\n`,
  );
  await closed;
  assert.deepEqual(
    intruder.lines.map((line) => line.id),
    ["a"],
    "nothing after the refused line is answered",
  );

  const api = client(server.socketPath);
  t.after(() => api.socket.destroy());
  await api.request("hello", { token });
  await api.request("pane.list");
  assert.equal(
    ((await api.request("pane.read", { pane_id: "w2:p3" })).error as { code: string }).code,
    "not_found",
  );
  assert.equal(
    ((await api.request("pane.read", { pane_id: "w1:p3" })).result as { type: string }).type,
    "pane_read",
  );
});


test("a disconnected socket replays original sequences after acknowledgement and detects retention loss", async (t) => {
  const { folder, cleanup } = await createSocketFolder();
  const { backend, setStatus } = scriptedBackend();
  const server = await startHerdSocketServer({ folder, backend, name: "herd-replay" });
  t.after(async () => { await server.close(); await cleanup(); });
  const token = (await readFile(server.tokenPath, "utf8")).trim();
  const initial = client(server.socketPath);
  await initial.request("hello", { token });
  const snapshot = (await initial.request("api.snapshot")).result as {
    cursor: { stream_id: string; sequence: number };
  };
  const initialClosed = new Promise<void>((resolve) => initial.socket.once("close", resolve));
  initial.socket.destroy(); await initialClosed;
  setStatus("3", "blocked"); setStatus("3", "done");

  const resumed = client(server.socketPath);
  t.after(() => resumed.socket.destroy());
  await resumed.request("hello", { token });
  const acknowledgement = await resumed.request("events.subscribe", {
    subscriptions: [{ type: "pane.agent_status_changed", pane_id: "w1:p3" }],
    stream_id: snapshot.cursor.stream_id, after_sequence: snapshot.cursor.sequence,
  });
  assert.equal((acknowledgement.result as { stream_id: string }).stream_id, snapshot.cursor.stream_id);
  await resumed.waitFor((line) => line.sequence === snapshot.cursor.sequence + 2);
  const replay = resumed.lines.filter((line) => line.event === "pane.agent_status_changed");
  assert.deepEqual(replay.map((line) => line.sequence), [snapshot.cursor.sequence + 1, snapshot.cursor.sequence + 2]);
  assert.deepEqual(replay.map((line) => (line.data as { agent_status: string }).agent_status), ["blocked", "done"]);
  assert.ok(replay.every((line) => line.stream_id === snapshot.cursor.stream_id));
  assert.ok(resumed.lines.indexOf(acknowledgement) < resumed.lines.indexOf(replay[0]!));
  setStatus("3", "working");
  await resumed.waitFor((line) => line.sequence === snapshot.cursor.sequence + 3);
  const resumedClosed = new Promise<void>((resolve) => resumed.socket.once("close", resolve));
  resumed.socket.destroy(); await resumedClosed;

  // The producer keeps history independently of a subscriber, then evicts the old cursor.
  for (let index = 0; index < 600; index += 1) setStatus("3", index % 2 === 0 ? "idle" : "working");
  const expired = client(server.socketPath);
  t.after(() => expired.socket.destroy());
  await expired.request("hello", { token });
  const loss = await expired.request("events.subscribe", {
    subscriptions: [{ type: "pane.agent_status_changed" }],
    stream_id: snapshot.cursor.stream_id, after_sequence: snapshot.cursor.sequence,
  });
  assert.equal((loss.error as { code: string }).code, "events_lost");
  const reconciled = (await expired.request("api.snapshot")).result as {
    cursor: { stream_id: string; sequence: number };
  };
  assert.equal(reconciled.cursor.stream_id, snapshot.cursor.stream_id);
  assert.equal(reconciled.cursor.sequence, snapshot.cursor.sequence + 603);
  const fresh = await expired.request("events.subscribe", {
    subscriptions: [{ type: "pane.agent_status_changed" }],
    stream_id: reconciled.cursor.stream_id, after_sequence: reconciled.cursor.sequence,
  });
  assert.equal((fresh.result as { type: string }).type, "subscription_started");
  setStatus("3", "blocked");
  await expired.waitFor((line) => line.sequence === reconciled.cursor.sequence + 1);
  assert.deepEqual(expired.lines.filter((line) => line.event).map((line) => line.sequence), [reconciled.cursor.sequence + 1]);
});
