import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";

// Real migrated SQLite storage, including restart and late upsert of a cancelled request.
test("auxiliary totals retain retries, count late settlement once, and flag partial usage/mixed prices", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-turn-brief-usage-"));
  const dbPath = join(directory, "sessions.db");
  let store = await SqliteSessionStore.openStartup({ dbPath });
  const sessionID = "brief-usage" as never;
  const now = Date.now();
  const base = { sessionID, providerId: "local", modelId: "m", querySource: "turn_brief", startedAt: now };
  const query = () => store.queryModelUsageSince({ sessionID, since: now - 10, querySource: "turn_brief" });
  try {
    await store.createSession({ id: sessionID, projectID: "p", slug: "brief", directory, title: "Brief", version: "test" } as never);
    await store.recordModelUsage({ ...base, id: "main", logicalRequestId: "main", querySource: "main_turn", status: "completed", inputTokens: 100, outputTokens: 20, costUsd: 0.1 });
    await store.recordModelUsage({ ...base, id: "brief1", logicalRequestId: "brief1", status: "completed", inputTokens: 10, outputTokens: 5, rawUsage: { inputTokens: 10, outputTokens: 5 }, costUsd: 0.01 });
    await store.recordModelUsage({ ...base, id: "brief2", logicalRequestId: "brief2", status: "running" });
    assert.deepEqual(await query(), { totalTokens: 15, costUsd: 0.01, unknownRequests: 1, unknownCostRequests: 1, historyComplete: true });
    store.close();
    store = await SqliteSessionStore.openStartup({ dbPath });
    assert.equal((await query()).unknownRequests, 1, "a restart does not turn an unsettled request into free usage");
    await store.recordModelUsage({ ...base, id: "brief2", logicalRequestId: "brief2", status: "completed", inputTokens: 12, outputTokens: 8, rawUsage: { inputTokens: 12, outputTokens: 8 }, costUsd: 0.02 });
    assert.deepEqual(await query(), { totalTokens: 35, costUsd: 0.03, unknownRequests: 0, unknownCostRequests: 0, historyComplete: true });
    await store.recordModelUsage({ ...base, id: "brief3", logicalRequestId: "brief3", status: "cancelled", inputTokens: 9 });
    assert.equal((await query()).unknownRequests, 1, "input-only does not prove output usage was zero");
    assert.equal((await query()).unknownCostRequests, 1);
    await store.recordModelUsage({ ...base, id: "brief3", logicalRequestId: "brief3", status: "completed", providerTotalTokens: 19 });
    assert.deepEqual(await query(), { totalTokens: 54, costUsd: 0.03, unknownRequests: 0, unknownCostRequests: 1, historyComplete: true });
    assert.equal((await store.queryModelUsageSince({ sessionID, since: 0 })).historyComplete, false, "pruned historical usage is not treated as a complete zero");
    const all = await store.queryModelUsageSince({ sessionID, since: now - 10 });
    assert.equal(all.totalTokens, 174, "normal tokens appear only in an unfiltered query");
    assert.equal(all.unknownCostRequests, 1, "known cost sum does not conceal an unpriced request");
    assert.equal((await store.queryModelUsageSince({ sessionID, since: now + 1 })).totalTokens, 0);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
