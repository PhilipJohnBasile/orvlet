// specs/session-fast-mode.md: a tiered draft promotion commits its session, tier, and execution state atomically.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { startProtocolAgent } from "./v4-host-harness.ts";

test(
  "a tiered draft retries first-input promotion after its atomic execution-state write fails",
  { timeout: 60_000 },
  async () => {
    // The loopback fixture stands in for a cloud endpoint that offers these speeds.
    const harness = await startProtocolAgent(() => ({ text: "The retry reached the model." }), {
      modelProperties: { requestControls: { serviceTiers: ["priority", "default", "flex"] } },
    });
    const databasePath = harness.home.env.ORVLET_SESSION_DB_PATH;
    assert.ok(databasePath, "the isolated session database path is configured");
    const database = new DatabaseSync(databasePath);

    try {
      const created = await harness.host.command("createSession", null, {
        workspaceId: harness.home.workspace,
      });
      assert.equal(created.status, "accepted", JSON.stringify(created));
      const sessionId = (created.result as { sessionId?: string } | undefined)?.sessionId;
      assert.ok(sessionId, "createSession returns a deferred draft id");
      await harness.host.subscribe(sessionId);

      const selected = await harness.host.command("setTaskServiceTier", sessionId, {
        selection: "flex",
      });
      assert.equal(selected.status, "accepted", JSON.stringify(selected));
      assert.equal(
        database.prepare("SELECT COUNT(*) AS count FROM session WHERE id = ?").get(sessionId)
          ?.count,
        0,
        "selecting a tier leaves the draft deferred",
      );

      database.exec(`
      CREATE TRIGGER reject_initial_execution_state
      BEFORE INSERT ON session_entry
      WHEN NEW.type = 'runtime/execution_state'
      BEGIN
        SELECT RAISE(ABORT, 'simulated initial execution-state persistence failure');
      END;
    `);

      const failed = await harness.host.command("sendText", sessionId, {
        text: "This input must not be admitted until the draft is persisted.",
      });
      assert.equal(failed.status, "failed", JSON.stringify(failed));
      assert.equal(failed.reasonCode, "fault.taskFastMode.unavailable");
      assert.equal(
        harness.model.turnRequests.length,
        0,
        "the failed promotion does not dispatch model input",
      );
      assert.equal(
        harness.model.requests.length,
        0,
        "the failed promotion causes no auxiliary model request either",
      );
      assert.equal(
        database.prepare("SELECT COUNT(*) AS count FROM session WHERE id = ?").get(sessionId)
          ?.count,
        0,
        "the tier and session row roll back together",
      );
      assert.equal(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM session_entry WHERE session_id = ? AND type = 'runtime/task_service_tier'",
          )
          .get(sessionId)?.count,
        0,
        "the failed transaction leaves no persisted task tier",
      );
      assert.equal(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM session_entry WHERE session_id = ? AND type = 'runtime/execution_state'",
          )
          .get(sessionId)?.count,
        0,
        "the failed transaction leaves no partially persisted execution state",
      );
      assert.equal(
        database
          .prepare("SELECT COUNT(*) AS count FROM session_input WHERE session_id = ?")
          .get(sessionId)?.count,
        0,
        "the failed promotion leaves no durable input admission",
      );

      database.exec("DROP TRIGGER reject_initial_execution_state");
      const retried = await harness.host.command("sendText", sessionId, {
        text: "Retry the same draft now.",
      });
      assert.equal(retried.status, "accepted", JSON.stringify(retried));
      await harness.host.waitForAnswer(sessionId, "The retry reached the model.");

      assert.equal(
        harness.model.turnRequests.length,
        1,
        "only the successful retry reaches the model",
      );
      assert.equal(
        harness.model.turnRequests[0]?.service_tier,
        "flex",
        "the retry retains its staged Economy tier",
      );
      assert.equal(
        database.prepare("SELECT COUNT(*) AS count FROM session WHERE id = ?").get(sessionId)
          ?.count,
        1,
        "retry promotion creates exactly one session row",
      );
      assert.equal(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM session_entry WHERE session_id = ? AND type = 'runtime/task_service_tier'",
          )
          .get(sessionId)?.count,
        1,
        "retry promotion persists exactly one task-tier entry",
      );
      assert.equal(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM session_entry WHERE session_id = ? AND type = 'runtime/execution_state'",
          )
          .get(sessionId)?.count,
        1,
        "retry promotion persists exactly one initial execution-state entry",
      );
      assert.equal(
        database
          .prepare("SELECT COUNT(*) AS count FROM session_input WHERE session_id = ?")
          .get(sessionId)?.count,
        1,
        "retry admits only its own input",
      );
    } finally {
      database.close();
      await harness.close();
    }
  },
);
