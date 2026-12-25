import assert from "node:assert/strict";
import test from "node:test";
import { activateSessionForResume, closeSession } from "../src/orvlet-protocol/server-operations.js";
import { acquireSessionResidencyFinalization, getSessionLifecycle } from "../src/orvlet-protocol/session-residency.js";
import type { OrvletProtocolAgentServerContext } from "../src/orvlet-protocol/server-types.js";

const workspace = { workspacePath: "/project", workspaceKey: "remote:build", workspaceIdentity: "remote:build", remoteSessionId: "remote-1" };
const sessionId = "session-under-test";
const reset = { sessionId, workspace, resetFault: true };

function fixture() {
  const events: string[] = [];
  const flags = { fail: false, pinned: false, pending: false, busy: false };
  const record = {
    workspace,
    persistence: "immediate",
    residencyFinalizationCount: 0,
    unsubscribe() { events.push("unsubscribe"); },
    app: {
      runtime: { hasResidencyBlockingWork: () => flags.busy },
      async close() {
        events.push("close");
        if (flags.fail) throw new Error("fixture release failed");
      },
    },
    eventStore: { async deleteSession() { events.push("cache"); } },
  };
  const sessions = new Map([[sessionId, record]]);
  const context = {
    sessions,
    v4Gateway: {
      hasResidencyBlockingCommands: () => flags.pinned,
      disposeSession() { assert.equal(sessions.get(sessionId), record); events.push("projection"); },
    },
    v4Interactions: { hasPendingForSession: () => flags.pending },
    deps: {},
  } as unknown as OrvletProtocolAgentServerContext;
  return { context, record, sessions, flags, events, lifecycle: getSessionLifecycle(context) };
}

test("session/close drains a live lease once and preserves projection ownership through release", async () => {
  const f = fixture();
  const release = acquireSessionResidencyFinalization(f.record);
  const closing = closeSession(f.context, { sessionId });
  const joined = closeSession(f.context, { sessionId });
  await new Promise<void>(resolve => setImmediate(resolve));
  try {
    assert.deepEqual(f.events, []);
    assert.equal(f.lifecycle.isStopping(sessionId), true);
    assert.equal(f.sessions.get(sessionId), f.record);
  } finally { release(); }
  assert.deepEqual(await Promise.all([closing, joined]), [{ closed: true }, { closed: true }]);
  assert.deepEqual(f.events, ["unsubscribe", "projection", "close", "cache"]);
  assert.equal(f.sessions.size, 0);
  assert.equal(f.lifecycle.getSnapshotSync(sessionId).state, "unloaded");
});

test("failed close blocks admission until explicit exact-owner recovery completes", async () => {
  const f = fixture();
  f.flags.fail = true;
  await assert.rejects(closeSession(f.context, { sessionId }), /fixture release failed/);
  assert.equal(f.lifecycle.isFaulted(sessionId), true);
  assert.equal(f.sessions.size, 0);
  await assert.rejects(activateSessionForResume(f.context, { sessionId, workspace }), /fault/i);
  await assert.rejects(closeSession(f.context, { sessionId }), /fault/i);
  await assert.rejects(closeSession(f.context, { sessionId, resetFault: true }));
  await assert.rejects(closeSession(f.context, { ...reset, workspace: { ...workspace, remoteSessionId: "remote-2" } }));
  await assert.rejects(closeSession(f.context, { ...reset, workspace: { ...workspace, workspaceIdentity: "remote:other", workspaceKey: "remote:other" } }));
  assert.equal(f.events.filter(e => e === "close").length, 1);
  await assert.rejects(closeSession(f.context, reset), /fixture release failed/);
  assert.equal(f.lifecycle.isFaulted(sessionId), true);
  f.flags.fail = false;
  assert.deepEqual(await closeSession(f.context, reset), { closed: true });
  assert.equal(f.lifecycle.getSnapshotSync(sessionId).state, "unloaded");
  assert.equal(f.events.filter(e => e === "close").length, 3);
  for (const stage of ["unsubscribe", "projection", "cache"]) assert.equal(f.events.filter(e => e === stage).length, 1);
  await assert.rejects(closeSession(f.context, reset));
});

test("persistence mismatch, queued commands and interactions preserve a live owner", async () => {
  const f = fixture();
  assert.deepEqual(await closeSession(f.context, { sessionId, expectedPersistence: "deferred" }), { closed: false });
  f.flags.pinned = true;
  await assert.rejects(closeSession(f.context, { sessionId }), /command/i);
  f.flags.pinned = false;
  f.flags.pending = true;
  await assert.rejects(closeSession(f.context, { sessionId }), /interaction/i);
  assert.deepEqual(f.events, []);
  assert.equal(f.sessions.get(sessionId), f.record);
  assert.equal(f.lifecycle.isReady(sessionId), true);
});

test("the last close check refuses a changed owner or persistence without detaching either runtime", async () => {
  for (const change of ["persistence", "owner", "queue"] as const) {
    const f = fixture();
    const release = acquireSessionResidencyFinalization(f.record);
    const closing = closeSession(f.context, { sessionId, expectedPersistence: "immediate" });
    const refused = assert.rejects(closing, /persistence|owner|command/i);
    if (change === "persistence") f.record.persistence = "deferred";
    if (change === "owner") f.sessions.set(sessionId, { ...f.record });
    if (change === "queue") f.flags.pinned = true;
    release();
    await refused;
    assert.deepEqual(f.events, []);
    assert.ok(f.sessions.has(sessionId));
    assert.equal(f.lifecycle.isReady(sessionId), true);
  }
});

test("recovery protects a replacement, rejects a competing reset and retries only the failed stage", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let attempts = 0;
  f.record.eventStore.deleteSession = async () => {
    if (++attempts === 1) throw new Error("fixture cache error");
    await gate;
  };
  await assert.rejects(closeSession(f.context, { sessionId }), /fixture cache error/);
  f.sessions.set(sessionId, { ...f.record });
  await assert.rejects(closeSession(f.context, reset));
  assert.equal(attempts, 1);
  f.sessions.delete(sessionId);
  const first = closeSession(f.context, reset);
  try {
    await assert.rejects(closeSession(f.context, reset), /in progress/);
    await assert.rejects(activateSessionForResume(f.context, { sessionId, workspace }), /fault/i);
  } finally { release(); }
  assert.deepEqual(await first, { closed: true });
  assert.equal(attempts, 2);
  assert.deepEqual(f.events, ["unsubscribe", "projection", "close"]);
  assert.equal(f.lifecycle.getSnapshotSync(sessionId).state, "unloaded");
});

test("bounded wait refuses a permanently busy runtime without unsubscribing or closing", { timeout: 10_000 }, async () => {
  const f = fixture();
  f.flags.busy = true;
  await assert.rejects(closeSession(f.context, { sessionId }), /still busy/);
  assert.equal(f.lifecycle.isReady(sessionId), true);
  assert.equal(f.sessions.get(sessionId), f.record);
  assert.deepEqual(f.events, []);
  f.flags.busy = false;
  assert.deepEqual(await closeSession(f.context, { sessionId }), { closed: true });
});
