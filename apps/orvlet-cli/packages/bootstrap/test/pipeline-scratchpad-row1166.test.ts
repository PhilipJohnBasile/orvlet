import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.js";
import { createPipelineScratchpadStore } from "../../core/src/subagent/pipeline-scratchpad-v153-row-1166.js";
import type { SessionId } from "@orvlet/contracts";

test("real SQLite cold reopen resolves owned checkpoints and keeps same-path remote identities separate", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-row1166-private-"));
  const dbPath = join(directory, "session.sqlite");
  let database = await SqliteSessionStore.openStartup({ dbPath });
  t.after(async () => { database.close(); await rm(directory, { recursive: true, force: true }); });
  for (const [id, identity] of [["remote-a", "host-a:workspace"], ["remote-b", "host-b:workspace"], ["fork-a", "host-a:workspace"]]) {
    await database.createSession({ id: id as SessionId, projectID: "private-project" as never, slug: id!, directory: "/same/filesystem/path", workspaceID: identity, title: "Synthetic test task", version: "test" } as never);
  }
  let clock = 90_000;
  const owner = createPipelineScratchpadStore(database, "remote-a" as SessionId, { now: () => clock++ })!;
  const empty = await owner.checkpointAt({ time: Infinity });
  await owner.write({ key: "decision", value: "early", writer: "workflow-actor" });
  const checkpoint = await owner.checkpointAt({ time: Infinity });
  const forkEntry = await owner.forkEntry({ childSessionId: "fork-a" as SessionId, boundary: { time: 90_000 } });
  assert.ok(forkEntry); await database.saveSessionEntry(forkEntry);
  await owner.write({ key: "decision", value: "late", writer: "reviewer" });
  const foreign = createPipelineScratchpadStore(database, "remote-b" as SessionId)!;
  await foreign.write({ key: "decision", value: "other identity", writer: "main" });
  database.close();
  database = await SqliteSessionStore.openStartup({ dbPath });
  const resumed = createPipelineScratchpadStore(database, "remote-a" as SessionId, { now: () => clock++ })!;
  const other = createPipelineScratchpadStore(database, "remote-b" as SessionId)!;
  const fork = createPipelineScratchpadStore(database, "fork-a" as SessionId, { now: () => clock++ })!;
  assert.equal((await resumed.read("decision"))?.value, "late");
  await assert.rejects(other.restoreCheckpoint(checkpoint), /another pipeline/u);
  await resumed.restoreCheckpoint(checkpoint);
  assert.equal((await resumed.read("decision"))?.value, "early");
  assert.equal((await resumed.read("decision"))?.writer, "workflow-actor");
  assert.equal((await other.read("decision"))?.value, "other identity");
  await fork.write({ key: "only-fork", value: "independent", writer: "main" });
  assert.equal(await resumed.read("only-fork"), undefined);
  await resumed.restoreCheckpoint(empty);
  assert.deepEqual(await resumed.list(), []);
  assert.equal((await fork.read("decision"))?.value, "early");
  assert.deepEqual((await database.sessionEntries({ sessionID: "remote-b" as SessionId })).map((entry) => entry.type), ["runtime/pipeline_scratchpad"]);
});
