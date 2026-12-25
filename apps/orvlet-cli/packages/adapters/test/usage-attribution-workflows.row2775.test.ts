import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";
import { queryUsageAttribution, WORKFLOW_FLAG_TOKENS } from "../src/storage/session-store/repositories/usage-attribution-query.ts";

// Row 2775 (specs/model-cost-and-budgets.md "Usage attribution"): the workflows cost driver on real migrated SQLite.
test("the workflows driver counts Workflow tool runs, sums the tokens of their turns and flags a heavy range", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-usage-workflows-"));
  const store = await SqliteSessionStore.openStartup({ dbPath: join(directory, "sessions.db") });
  const sessionID = "wf-usage" as never;
  const now = Date.now();
  try {
    await store.createSession({ id: sessionID, projectID: "p", slug: "wf", directory, title: "WF", version: "test" } as never);
    const db = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db;
    const tool = (id: string, name: string, turn: string) =>
      db
        .prepare(`insert into tool_usage (id, session_id, turn_id, tool_call_id, tool_name, status, started_at, output_bytes) values (?, ?, ?, ?, ?, 'completed', ?, 10)`)
        .run(id, sessionID as string, turn, id, name, now);
    tool("t1", "Workflow", "turn-a");
    tool("t2", "CreateWorkflow", "turn-a"); // a dynamic workflow counts like the legacy tool
    tool("t3", "Workflow", "turn-b");
    tool("t4", "Bash", "turn-c");
    const record = (id: string, turn: string, tokens: number) =>
      store.recordModelUsage({ id, logicalRequestId: id, sessionID, providerId: "local", modelId: "m", querySource: "main_turn", turnID: turn, startedAt: now, status: "completed", inputTokens: tokens, outputTokens: 0, rawUsage: { inputTokens: tokens, outputTokens: 0 } } as never);
    await record("m1", "turn-a", 60_000);
    await record("m2", "turn-b", 50_000);
    await record("m3", "turn-c", 900_000);
    const driver = () => queryUsageAttribution(db, now - 1000, now + 1000).costDrivers.find((entry) => entry.kind === "workflows")!;
    assert.equal(driver().count, 3, "three workflow-starting calls (Workflow and CreateWorkflow); the Bash call is not counted");
    assert.equal(driver().tokens, 110_000, "tokens of the two distinct turns that ran a workflow, not of the Bash turn");
    assert.equal(driver().flagged, true);
    assert.ok(110_000 >= WORKFLOW_FLAG_TOKENS);
    assert.equal(queryUsageAttribution(db, now + 5_000, now + 6_000).costDrivers.find((entry) => entry.kind === "workflows")!.count, 0, "an empty range reports zero and is not flagged");
    assert.equal(queryUsageAttribution(db, now + 5_000, now + 6_000).costDrivers.find((entry) => entry.kind === "workflows")!.flagged, false);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
