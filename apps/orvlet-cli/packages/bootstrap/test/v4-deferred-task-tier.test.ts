// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-deferred-task-tier.test.ts
// specs/session-fast-mode.md: a draft stages its choice, then first-input promotion commits it before model dispatch.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { sessionMgmtHandlers } from "../src/orvlet-protocol-v4/commands/handlers/session-mgmt.ts";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/orvlet-protocol-v4/commands/types.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost, startScriptedModel, type ScriptedModel } from "./v4-host-harness.ts";

interface RunningAgent {
  host: FakeHost;
  stop(): Promise<void>;
}

async function startAgent(home: AcpHome): Promise<RunningAgent> {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
  return {
    host,
    stop: async () => {
      host.input.end();
      await agent.catch(() => undefined);
    },
  };
}

async function fixture() {
  let database: DatabaseSync | undefined;
  const observations: Array<{ body: Record<string, unknown>; entries: Array<{ session_id: string; data: string }> }> = [];
  const model: ScriptedModel = await startScriptedModel((body) => {
    const activeDatabase = database;
    if (!activeDatabase) throw new Error("session database is not ready for model dispatch");
    const entries = activeDatabase
      .prepare("SELECT session_id, data FROM session_entry WHERE type = 'runtime/task_service_tier'")
      .all() as Array<{ session_id: string; data: string }>;
    observations.push({ body, entries });
    return { text: `Reply ${observations.length}` };
  });
  const home = await createAcpHome(model.port, undefined, { modelProperties: { requestControls: { serviceTiers: ["priority", "default", "flex"] } } });
  const dbPath = home.env.ORVLET_SESSION_DB_PATH;
  assert.ok(dbPath, "the isolated session database path is configured");
  const openedDatabase = new DatabaseSync(dbPath);
  database = openedDatabase;
  let agent = await startAgent(home);
  return {
    agent,
    database: openedDatabase,
    home,
    model,
    observations,
    restart: async () => {
      await agent.stop();
      agent = await startAgent(home);
      return agent;
    },
    cleanup: async () => {
      await agent.stop();
      openedDatabase.close();
      await model.close();
      await home.cleanup();
    },
  };
}

async function createDraft(host: FakeHost, workspace: string): Promise<string> {
  const ack = await host.command("createSession", null, { workspaceId: workspace });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId?: string } | undefined)?.sessionId;
  assert.ok(sessionId, "createSession returns the deferred draft id");
  await host.subscribe(sessionId);
  return sessionId;
}

async function sendAndWait(host: FakeHost, sessionId: string, text: string, answer: string): Promise<void> {
  const ack = await host.command("sendText", sessionId, { text });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  await host.waitForAnswer(sessionId, answer);
}

test("createSession firstInput stores Economy with the session before the first model request", { timeout: 60_000 }, async () => {
  const current = await fixture();
  try {
    const ack = await current.agent.host.command("createSession", null, {
      workspaceId: current.home.workspace,
      config: { serviceTierSelection: "flex" },
      firstInput: { text: "Start this Economy task." },
    });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId?: string } | undefined)?.sessionId;
    assert.ok(sessionId);
    await current.agent.host.subscribe(sessionId);
    await current.agent.host.waitForAnswer(sessionId, "Reply 1");

    assert.equal(current.observations.length, 1);
    assert.equal(current.observations[0]?.body.service_tier, "flex");
    assert.deepEqual(current.observations[0]?.entries.map((entry) => [entry.session_id, JSON.parse(entry.data)]), [
      [sessionId, { selection: "flex" }],
    ]);
  } finally {
    await current.cleanup();
  }
});

test("a menu choice stays draft-local, survives resume, and does not affect another task", { timeout: 90_000 }, async () => {
  const current = await fixture();
  try {
    const prioritized = await createDraft(current.agent.host, current.home.workspace);
    const changed = await current.agent.host.command("setTaskServiceTier", prioritized, { selection: "flex" });
    assert.equal(changed.status, "accepted", JSON.stringify(changed));
    assert.equal(
      current.database.prepare("SELECT COUNT(*) AS count FROM session WHERE id = ?").get(prioritized)?.count,
      0,
      "changing a draft menu choice does not promote or persist the session",
    );
    assert.deepEqual(
      current.database
        .prepare("SELECT * FROM session_entry WHERE session_id = ? AND type = 'runtime/task_service_tier'")
        .all(prioritized),
      [],
      "the staged choice waits for first-input promotion",
    );
    await sendAndWait(current.agent.host, prioritized, "First Economy input", "Reply 1");

    const inherited = await createDraft(current.agent.host, current.home.workspace);
    await sendAndWait(current.agent.host, inherited, "Independent inherited input", "Reply 2");
    assert.equal(current.observations[0]?.body.service_tier, "flex");
    assert.equal(current.observations[0]?.entries.some((entry) => entry.session_id === prioritized), true);
    assert.equal(current.observations[1]?.body.service_tier, undefined);
    assert.equal(current.observations[1]?.entries.some((entry) => entry.session_id === inherited), false);

    const resumed = await current.restart();
    await resumed.host.subscribe(prioritized);
    await resumed.host.subscribe(inherited);
    await sendAndWait(resumed.host, prioritized, "Resumed Economy input", "Reply 3");
    await sendAndWait(resumed.host, inherited, "Resumed inherited input", "Reply 4");
    assert.equal(current.observations[2]?.body.service_tier, "flex", "resume restores tier before its first request");
    assert.equal(current.observations[3]?.body.service_tier, undefined, "another task remains inherited after resume");
  } finally {
    await current.cleanup();
  }
});

test("failed nested firstInput closes only its new deferred draft and preserves the original error", async () => {
  const createdSessionId = "newly-created-deferred-session";
  const existingSessionId = "unrelated-persisted-session";
  const record = {
    app: { sessionId: createdSessionId },
    persistence: "deferred",
    traceContext: {},
    workspace: { workspacePath: "/tmp/project" },
  } as unknown as V4SessionRecordView;
  const originalError = Object.assign(new Error("initial tier commit failed"), {
    reasonCode: "fault.taskFastMode.unavailable",
  });
  const closed: string[] = [];
  let admissionAttempted = false;
  let cancellationAttempted = false;
  const host = {
    getRecord: (sessionId: string) => (sessionId === createdSessionId ? record : undefined),
    createSessionRecord: async () => ({ sessionId: createdSessionId }),
    admitInputCommand: async () => {
      admissionAttempted = true;
      throw originalError;
    },
    cancelInputCommand: async () => {
      cancellationAttempted = true;
    },
    closeSession: async (sessionId: string) => {
      closed.push(sessionId);
    },
  } as unknown as V4CommandCoreHost;
  const envelope = {
    commandId: "create-session-with-first-input",
    clientId: "fixture-client",
    sessionId: null,
    type: "createSession",
    issuedAt: Date.now(),
    payload: {
      workspaceId: "/tmp/project",
      firstInput: { text: "Do not admit this failed input." },
    },
  } as unknown as CommandEnvelope;

  await assert.rejects(sessionMgmtHandlers.createSession(host, envelope), (error) => error === originalError);
  assert.equal(admissionAttempted, true);
  assert.equal(cancellationAttempted, false);
  assert.deepEqual(closed, [createdSessionId]);
  assert.notEqual(closed[0], existingSessionId, "cleanup never targets an existing session");
});
