import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pluginStoragePath, runPluginStorage } from "../src/plugins/pluginSurfaces.js";

const operations = [
  { op: "get", key: "safe" },
  { op: "list" },
  { op: "set", key: "safe", value: "replacement" },
  { op: "delete", key: "safe" },
];

for (const [name, text, message] of [
  ["malformed JSON", '{"secret":"DO_NOT_EXPOSE",', /not valid/],
  ["null document", "null", /not valid/],
  ["wrong version", '{"version":2,"entries":{}}', /not valid/],
  ["array entries", '{"version":1,"entries":["private"]}', /not valid/],
  ["empty key", '{"version":1,"entries":{"":"private"}}', /invalid key/],
  ["control key", JSON.stringify({ version: 1, entries: { "bad\nkey": "private" } }), /invalid key/],
  ["long key", JSON.stringify({ version: 1, entries: { ["x".repeat(201)]: "private" } }), /invalid key/],
  ["too many keys", JSON.stringify({ version: 1, entries: Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`key${i}`, i])) }), /1000 keys/],
  ["oversized bytes", JSON.stringify({ version: 1, entries: { safe: "é".repeat(600000) } }), /1 MiB/],
] as const) {
  test(`persisted storage refuses ${name} without exposing or replacing the file`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orvlet-row340-invalid-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = pluginStoragePath(root, "example@local");
    await writeFile(path, text, { mode: 0o600 });
    for (const operation of operations) {
      await assert.rejects(runPluginStorage(root, "example@local", operation), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, message);
        assert.ok(!error.message.includes("DO_NOT_EXPOSE"));
        return true;
      });
      assert.equal(await readFile(path, "utf8"), text);
    }
    // A refused plugin's corrupt store never blocks another plugin on the same Host.
    await runPluginStorage(root, "other@local", { op: "set", key: "safe", value: 7 });
    assert.deepEqual(await runPluginStorage(root, "other@local", { op: "get", key: "safe" }), { found: true, value: 7 });
  });
}

test("version-1 storage survives concurrent writes and restart at the key limit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row340-valid-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const plugin = "example@local";
  assert.deepEqual(await runPluginStorage(root, plugin, { op: "get", key: "missing" }), { found: false });
  await Promise.all(Array.from({ length: 8 }, (_, i) => runPluginStorage(root, plugin, { op: "set", key: `key${i}`, value: { count: i } })));
  assert.equal((await runPluginStorage(root, plugin, { op: "list" }) as { keys: string[] }).keys.length, 8);
  const path = pluginStoragePath(root, plugin);
  const entries = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`key${i}`, i]));
  await writeFile(path, JSON.stringify({ version: 1, entries }));
  await runPluginStorage(root, plugin, { op: "set", key: "key0", value: { text: "preserved", nested: [true, null, 42] } });
  assert.deepEqual(await runPluginStorage(root, plugin, { op: "get", key: "key0" }), { found: true, value: { text: "preserved", nested: [true, null, 42] } });
  const before = await readFile(path, "utf8");
  await assert.rejects(runPluginStorage(root, plugin, { op: "set", key: "extra", value: 0 }), /1000 keys/);
  assert.equal(await readFile(path, "utf8"), before);
  assert.deepEqual(await runPluginStorage(root, plugin, { op: "delete", key: "key999" }), { deleted: true });
  assert.deepEqual(await runPluginStorage(root, plugin, { op: "set", key: "extra", value: 0 }), { ok: true });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("storage accepts exactly 1 MiB and rejects one additional byte", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row340-limit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = pluginStoragePath(root, "example@local");
  const document = JSON.stringify({ version: 1, entries: { safe: 1 } });
  const exact = document + " ".repeat(1024 * 1024 - Buffer.byteLength(document));
  await writeFile(path, exact);
  assert.deepEqual(await runPluginStorage(root, "example@local", { op: "get", key: "safe" }), { found: true, value: 1 });
  await writeFile(path, exact + " ");
  await assert.rejects(runPluginStorage(root, "example@local", { op: "get", key: "safe" }), /1 MiB/);
  assert.equal(await readFile(path, "utf8"), exact + " ");
});
