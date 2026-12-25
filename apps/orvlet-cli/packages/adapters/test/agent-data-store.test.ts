// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/agent-data-store.test.ts
// Per-agent private databases (specs/agent-data.md): one private SQLite file per agent key, data
// kept across store instances, limits enforced, and agents never see each other's data.
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AGENT_DATA_MAX_TOTAL_BYTES, AGENT_DATA_MAX_VALUE_BYTES } from "@orvlet/contracts";
import { SqliteAgentDataStore, agentDataFileName } from "../src/storage/agent-data-store.ts";

async function withRoot(body: (root: string) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-agent-data-"));
  try {
    await body(join(base, "agent-data"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("values persist per agent, in private files, across store instances", async () => {
  await withRoot(async (root) => {
    const store = new SqliteAgentDataStore({ rootDir: root });
    await store.set("custom:archivist", "log/1", { text: "first" });
    await store.set("custom:archivist", "log/2", [1, 2, 3]);
    await store.set("custom:other", "log/1", "not yours");
    store.close();

    const files = (await readdir(root)).filter((name) => name.endsWith(".sqlite")).sort();
    assert.deepEqual(files, [agentDataFileName("custom:archivist"), agentDataFileName("custom:other")].sort());
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    for (const file of files) assert.equal((await stat(join(root, file))).mode & 0o777, 0o600);

    const reopened = new SqliteAgentDataStore({ rootDir: root });
    assert.deepEqual((await reopened.get("custom:archivist", "log/1"))?.value, { text: "first" });
    assert.deepEqual((await reopened.get("custom:other", "log/1"))?.value, "not yours");
    const list = await reopened.list("custom:archivist", { prefix: "log/", limit: 1 });
    assert.equal(list.total, 2);
    assert.equal(list.entries.length, 1);
    assert.equal((await reopened.list("custom:archivist", { prefix: "nope", limit: 10 })).total, 0);
    assert.equal(await reopened.delete("custom:archivist", "log/1"), true);
    assert.equal(await reopened.delete("custom:archivist", "log/1"), false);
    assert.equal(await reopened.get("custom:archivist", "log/1"), undefined);
    reopened.close();
  });
});

test("keys with SQL or LIKE characters are plain keys; file names never collide", async () => {
  await withRoot(async (root) => {
    const store = new SqliteAgentDataStore({ rootDir: root });
    await store.set("custom:a", "50%_off'; DROP TABLE entries; --", true);
    assert.equal((await store.list("custom:a", { prefix: "50%", limit: 10 })).total, 1);
    assert.equal((await store.list("custom:a", { prefix: "5_", limit: 10 })).total, 0, "no wildcards");
    assert.notEqual(agentDataFileName("custom:a-b"), agentDataFileName("custom-a:b"));
    store.close();
  });
});

test("limits are refused, never truncated", async () => {
  await withRoot(async (root) => {
    const store = new SqliteAgentDataStore({ rootDir: root });
    await assert.rejects(store.set("custom:a", "", 1), /at least 1|too small|String must contain/i);
    await assert.rejects(store.set("custom:a", "x".repeat(201), 1));
    await assert.rejects(store.set("custom:a", "bad\u0000key", 1), /control characters/);
    await assert.rejects(
      store.set("custom:a", "big", "y".repeat(AGENT_DATA_MAX_VALUE_BYTES)),
      /the limit is 65,536 bytes/,
    );
    await assert.rejects(store.set("custom:a", "none", undefined), /value is required/);
    await assert.rejects(store.get("", "k"), /agent key/);
    assert.equal(await store.get("custom:a", "big"), undefined);
    store.close();
  });
});

test("an agent's values are capped in all; replacing a value counts only the new one", async () => {
  await withRoot(async (root) => {
    const store = new SqliteAgentDataStore({ rootDir: root });
    const chunk = "é".repeat(30_000); // 60,000 UTF-8 bytes, 62 serialized with the quotes
    const fits = Math.floor(AGENT_DATA_MAX_TOTAL_BYTES / 60_002);
    for (let index = 0; index < fits; index += 1) await store.set("custom:a", `k${index}`, chunk);
    await assert.rejects(store.set("custom:a", "one-more", chunk), /16,777,216 bytes in all/);
    await store.set("custom:a", "k0", chunk);
    await store.set("custom:b", "other agent", chunk);
    await store.delete("custom:a", "k1");
    await store.set("custom:a", "one-more", chunk);
    store.close();
  });
});
