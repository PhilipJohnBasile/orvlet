import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindAgentDataPort } from "@orvlet/contracts";
import { SqliteAgentDataStore, agentDataFileName } from "../src/storage/agent-data-store.js";

const CLOSED = /This agent database store is closed/;
async function withRoot(body: (root: string) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-row332-lifecycle-"));
  try {
    await body(join(base, "agent-data"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("disposal before first use rejects every operation without creating an agent folder", async () => {
  await withRoot(async (root) => {
    const store = new SqliteAgentDataStore({ rootDir: root });
    store.close();
    store.close();
    await assert.rejects(store.set("custom:a", "k", 1), CLOSED);
    await assert.rejects(store.get("custom:a", "k"), CLOSED);
    await assert.rejects(store.delete("custom:a", "k"), CLOSED);
    await assert.rejects(store.list("custom:a", { limit: 10 }), CLOSED);
    await assert.rejects(stat(root), { code: "ENOENT" });
  });
});

test("disposal while a lazy open is pending closes admission to all waiting operations", async () => {
  await withRoot(async (root) => {
    const store = new SqliteAgentDataStore({ rootDir: root });
    const pending = [
      store.set("custom:a", "late", true),
      store.get("custom:a", "late"),
      store.delete("custom:a", "late"),
      store.list("custom:a", { limit: 10 }),
    ];
    store.close();
    const results = await Promise.allSettled(pending);
    for (const result of results) {
      assert.equal(result.status, "rejected");
      if (result.status === "rejected") assert.match(String(result.reason), CLOSED);
    }
    assert.equal(
      (await readdir(root)).some((file) => file.endsWith(".sqlite")),
      false,
    );
    const reopened = new SqliteAgentDataStore({ rootDir: root });
    try {
      assert.equal(await reopened.get("custom:a", "late"), undefined);
    } finally {
      reopened.close();
    }
  });
});

test("a pending cached-open write cannot mutate durable data after the owner closes", async () => {
  await withRoot(async (root) => {
    const store = new SqliteAgentDataStore({ rootDir: root });
    await store.set("custom:a", "value", "original");
    const late = store.set("custom:a", "value", "late");
    store.close();
    await assert.rejects(late, CLOSED);
    await assert.rejects(store.get("custom:a", "value"), CLOSED);
    const reopened = new SqliteAgentDataStore({ rootDir: root });
    try {
      assert.equal((await reopened.get("custom:a", "value"))?.value, "original");
    } finally {
      reopened.close();
    }
  });
});

test("bound remote/project/user/plugin agent namespaces remain private through cold reopen", async () => {
  await withRoot(async (root) => {
    const keys = [
      "project:ssh-a:/same/path#helper",
      "project:ssh-b:/same/path#helper",
      "custom:helper",
      "plugin:tools@source-a#helper",
      "plugin:tools@source-b#helper",
    ];
    const store = new SqliteAgentDataStore({ rootDir: root });
    for (const [index, key] of keys.entries())
      await bindAgentDataPort(store, key).set("data", { index });
    store.close();
    store.close();
    const reopened = new SqliteAgentDataStore({ rootDir: root });
    try {
      for (const [index, key] of keys.entries()) {
        assert.deepEqual((await bindAgentDataPort(reopened, key).get("data"))?.value, { index });
        assert.equal((await stat(join(root, agentDataFileName(key)))).mode & 0o777, 0o600);
      }
      assert.equal(
        (await readdir(root)).filter((file) => file.endsWith(".sqlite")).length,
        keys.length,
      );
      await bindAgentDataPort(reopened, keys[0]!).delete("data");
      assert.deepEqual((await bindAgentDataPort(reopened, keys[1]!).get("data"))?.value, {
        index: 1,
      });
    } finally {
      reopened.close();
    }
  });
});
