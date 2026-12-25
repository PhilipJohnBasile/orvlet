// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-team-worker-roster.test.ts
// Team workers in the desktop roster (specs/agent-teams.md, "Subagent roster actions" and
// "Dispatch") through the real agent over stdio, in "Ask before changes": a worker started by
// TeamDispatch is a cancellable background work with its child session (Stop), is listed by the
// Subagents directory while it runs and in Ended once stopped, and a `messageSubagent` revives it.
// Team board and channel calls never ask; no approval is raised at all. Scripted model on 127.0.0.1.
import assert from "node:assert/strict";
import test from "node:test";
import { startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

type Body = Record<string, unknown>;
const messages = (body: Body) => (body.messages as Array<{ role: string; content?: unknown }>) ?? [];
const toolResults = (body: Body) =>
  messages(body)
    .filter((message) => message.role === "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const REVIVE = "USER-REVIVE-7a1c";

test("a TeamDispatch worker can be stopped and revived from the roster, and team calls never ask", { timeout: 120_000 }, async () => {
  const workerHeld = deferred();
  const release = deferred<ModelStep>();
  const revived = deferred<string>();
  let workerStep = 0;
  const respond = async (body: Body): Promise<ModelStep> => {
    const sent = JSON.stringify(messages(body));
    const results = toolResults(body);
    if (sent.includes("You are teammate")) {
      if (sent.includes(REVIVE)) {
        revived.resolve(sent);
        return { text: "Revived worker done." };
      }
      workerStep += 1;
      const name = /You are teammate \W*(worker-[\w-]+)/u.exec(sent)?.[1] ?? "";
      const cardId = /Your card: (card_[\w-]+)/u.exec(sent)?.[1] ?? "";
      if (workerStep === 1) return { toolCall: { name: "TeamBoard", arguments: { action: "get", card_id: cardId, as: name } } };
      if (workerStep === 2) return { toolCall: { name: "TeamChannel", arguments: { action: "read", channel: `@${name}`, as: name } } };
      workerHeld.resolve();
      // Stay running until the user stops this worker (the request is then aborted).
      return release.promise;
    }
    if (!sent.includes("Run the team")) return { text: "Fixture title" };
    switch (results.length) {
      case 0:
        return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Migrate config" } } };
      case 1:
        return { toolCall: { name: "TeamBoard", arguments: { action: "list" } } };
      case 2:
        return { toolCall: { name: "TeamChannel", arguments: { action: "publish", channel: "#build", body: "Plan ready." } } };
      case 3:
        return { toolCall: { name: "TeamDispatch", arguments: { max_workers: 1 } } };
      default:
        return { text: "Team running." };
    }
  };
  const harness = await startProtocolAgent(respond, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  const host = harness.host;
  const state = <T,>(sessionId: string, key: string): T | undefined => {
    let value: unknown;
    for (const wire of host.frames) {
      if (wire.topic !== `conversation/${sessionId}`) continue;
      const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
      if (!payload) continue;
      const snapshot = payload.snapshot as Record<string, unknown> | undefined;
      if (payload.kind === "snapshot" && snapshot && key in snapshot) value = snapshot[key];
      for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
        if (delta.op === "state.updated" && delta.patch && key in delta.patch) value = delta.patch[key];
      }
    }
    return value as T | undefined;
  };
  try {
    const created = await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    await host.command("sendText", sessionId, { text: "Run the team" });
    await workerHeld.promise;

    // No approval was asked for TeamBoard, TeamChannel, TeamDispatch or the worker's team calls.
    const pending = state<unknown[]>(sessionId, "pendingInteractions") ?? [];
    assert.equal(pending.length, 0, JSON.stringify(pending));

    // The worker is a cancellable background work with its child session: the roster's Stop.
    type Work = { workId: string; kind: string; status: string; childSessionId?: string; cancellable?: boolean; title: string };
    const works = () => state<Work[]>(sessionId, "backgroundWorks") ?? [];
    await host.waitFor(() => works().some((work) => work.kind === "subagent" && work.status === "running"), 10_000, "the worker's work");
    const work = works().find((entry) => entry.kind === "subagent")!;
    assert.equal(work.cancellable, true);
    assert.ok(work.childSessionId, JSON.stringify(work));
    assert.match(work.title, /^Team worker worker-/u);
    const childSessionId = work.childSessionId!;

    const directory = async () => {
      const response = await host.call("session/subagents", { sessionId, endedLimit: 20 });
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return response.result as { running: Array<{ childSessionId: string; title: string }>; ended: { total: number; items: Array<{ childSessionId: string; title: string; status: string }> } };
    };
    assert.ok((await directory()).running.some((entry) => entry.childSessionId === childSessionId), "listed as running");

    const stop = await host.command("cancelBackgroundWork", sessionId, { workId: work.workId });
    assert.equal(stop.status, "accepted", JSON.stringify(stop));
    release.resolve({ text: "Stopped." });
    await host.waitFor(() => works().find((entry) => entry.workId === work.workId)?.status !== "running", 15_000, "the work to stop");
    let ended = await directory();
    for (let attempt = 0; attempt < 40 && !ended.ended.items.some((item) => item.childSessionId === childSessionId); attempt += 1) {
      await new Promise((done) => setTimeout(done, 100));
      ended = await directory();
    }
    const endedItem = ended.ended.items.find((item) => item.childSessionId === childSessionId);
    assert.ok(endedItem, JSON.stringify(ended));
    assert.match(endedItem.title, /^Team worker worker-/u);

    // Revive from the Ended row: the same messageSubagent path.
    const revive = await host.command("messageSubagent", sessionId, { childSessionId, message: REVIVE });
    assert.equal(revive.status, "accepted", JSON.stringify(revive));
    assert.equal((revive.result as { delivery: string }).delivery, "resumed_background");
    assert.ok((await revived.promise).includes(REVIVE));
    // After the revived run ends, the worker keeps its name (not the revive message's summary).
    let after = await directory();
    for (let attempt = 0; attempt < 50 && !after.ended.items.some((item) => item.childSessionId === childSessionId); attempt += 1) {
      await new Promise((done) => setTimeout(done, 100));
      after = await directory();
    }
    assert.match(after.ended.items.find((item) => item.childSessionId === childSessionId)?.title ?? "", /^Team worker worker-/u);
    assert.equal((state<unknown[]>(sessionId, "pendingInteractions") ?? []).length, 0);
  } finally {
    release.resolve({ text: "Stopped." });
    await harness.close();
  }
});

