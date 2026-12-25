// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-create-session-fast-mode-failure.test.ts
// specs/session-fast-mode.md: an explicit draft tier commits with its session before firstInput admission.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { startProtocolAgent, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
let failureDb: DatabaseSync;

before(async () => {
  harness = await startProtocolAgent(() => ({ text: "The initial input must not run." }));
  const initialized = await harness.host.command("createSession", null, {
    workspaceId: harness.home.workspace,
  });
  assert.equal(initialized.status, "accepted", JSON.stringify(initialized));
  const dbPath = harness.home.env.ORVLET_SESSION_DB_PATH;
  assert.ok(dbPath, "the isolated session database path is configured");
  failureDb = new DatabaseSync(dbPath);
  failureDb.exec(`
    CREATE TRIGGER reject_task_service_tier_entry
    BEFORE INSERT ON session_entry
    WHEN NEW.type = 'runtime/task_service_tier'
    BEGIN
      SELECT RAISE(ABORT, 'simulated task-tier persistence failure');
    END;
  `);
});

after(async () => {
  failureDb?.close();
  await harness?.close();
});

for (const config of [
  { fastMode: true },
  { serviceTierSelection: "flex" },
] as const) {
  test(`createSession fails without admitting firstInput when tier persistence fails (${JSON.stringify(config)})`, async () => {
    const countSessions = () => failureDb.prepare("SELECT COUNT(*) AS count FROM session").get()?.count;
    const beforeCount = countSessions();
    const ack = await harness.host.command("createSession", null, {
      workspaceId: harness.home.workspace,
      config,
      firstInput: { text: "Do not send this until the task tier is saved." },
    });

    assert.equal(ack.status, "failed");
    assert.equal(ack.reasonCode, "fault.taskFastMode.unavailable");
    assert.equal(ack.message, "Task processing tier could not be saved for this task.");
    assert.equal(harness.model.turnRequests.length, 0, "the nested firstInput was never dispatched to the model");
    assert.equal(countSessions(), beforeCount, "failed atomic tier persistence leaves no empty session row");
    assert.equal(
      failureDb.prepare("SELECT COUNT(*) AS count FROM session_input").get()?.count,
      0,
      "failed first-input promotion leaves no durable input admission",
    );
  });
}

for (const config of [
  { fastMode: true },
  { fastMode: false },
  { serviceTierSelection: "priority" },
  { serviceTierSelection: "flex" },
] as const) {
  test(`createSession rejects external-agent tier ${JSON.stringify(config)} before creating a session or dispatching input`, async () => {
    const countSessions = () => failureDb.prepare("SELECT COUNT(*) AS count FROM session").get()?.count;
    const beforeCount = countSessions();
    assert.equal(typeof beforeCount, "number");
    const ack = await harness.host.command("createSession", null, {
      workspaceId: harness.home.workspace,
      externalAgent: { id: "fixture-external-agent", worktree: false },
      config,
      firstInput: { text: "An unsupported setting must not be silently ignored." },
    });

    assert.equal(ack.status, "failed", JSON.stringify(ack));
    assert.equal(ack.reasonCode, "fault.taskFastMode.unavailable");
    assert.equal(countSessions(), beforeCount, "no external-agent session was created");
    assert.equal(harness.model.turnRequests.length, 0, "the nested firstInput was not dispatched");
  });
}
