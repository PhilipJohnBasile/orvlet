import assert from "node:assert/strict";
import { test } from "node:test";
import { createKeyedInstructionStore, formatKeyedInstructionUpdate } from "../src/plugin-reference/keyed-instructions.js";

test("updates carry only changes and nothing when unchanged", () => {
  const store = createKeyedInstructionStore();
  assert.equal(store.set("p", "style", "Be brief."), undefined);
  assert.equal(store.set("p", "lang", "Reply in English."), undefined);
  const first = store.takeUpdate();
  assert.equal(first.added.length, 2);
  assert.equal(formatKeyedInstructionUpdate(store.takeUpdate()), undefined);
  store.set("p", "style", "Be very brief.");
  store.remove("p", "lang");
  const text = formatKeyedInstructionUpdate(store.takeUpdate())!;
  assert.match(text, /~ \[p\/style\] Be very brief\./);
  assert.match(text, /- \[p\/lang\] removed/);
  assert.doesNotMatch(text, /Reply in English/);
});

test("compaction re-sends the whole set and invalid entries are rejected", () => {
  const store = createKeyedInstructionStore();
  store.set("p", "a", "x");
  store.takeUpdate();
  store.resetSent();
  assert.equal(store.takeUpdate().added.length, 1);
  assert.ok(store.set("p", "bad key", "x"));
  assert.ok(store.set("p", "k", "x".repeat(5000)));
  for (let i = 0; i < 15; i++) assert.equal(store.set("p", `k${i}`, "x"), undefined);
  assert.ok(store.set("p", "overflow", "x"));
  store.removePlugin("p");
  assert.equal(store.size(), 0);
});

test("the update formatter names exactly what changed", () => {
  const store = createKeyedInstructionStore();
  store.set("plugin-one", "style", "Be brief.");
  assert.equal(
    formatKeyedInstructionUpdate(store.takeUpdate()),
    ["Plugin instruction changes since the last step:", "+ [plugin-one/style] Be brief."].join("\n"),
  );
  store.set("plugin-one", "style", "Be very brief.");
  store.set("plugin-two", "lang", "English.");
  assert.equal(
    formatKeyedInstructionUpdate(store.takeUpdate()),
    [
      "Plugin instruction changes since the last step:",
      "+ [plugin-two/lang] English.",
      "~ [plugin-one/style] Be very brief.",
    ].join("\n"),
  );
  store.remove("plugin-two", "lang");
  assert.equal(
    formatKeyedInstructionUpdate(store.takeUpdate()),
    ["Plugin instruction changes since the last step:", "- [plugin-two/lang] removed"].join("\n"),
  );
});

test("limits count per plugin and per session, and removal frees a slot", () => {
  const store = createKeyedInstructionStore();
  for (let i = 0; i < 16; i++) assert.equal(store.set("plugin-one", `key-${i}`, "x"), undefined);
  assert.equal(
    store.set("plugin-one", "overflow", "x"),
    "A plugin may keep at most 16 instructions.",
  );
  for (const plugin of ["plugin-two", "plugin-three", "plugin-four"]) {
    for (let i = 0; i < 16; i++) assert.equal(store.set(plugin, `key-${i}`, "x"), undefined);
  }
  assert.equal(store.size(), 64);
  assert.equal(
    store.set("plugin-five", "one-more", "x"),
    "A session holds at most 64 plugin instructions.",
  );
  assert.equal(store.remove("plugin-four", "key-0"), true);
  assert.equal(store.set("plugin-five", "one-more", "x"), undefined);
  assert.equal(store.removePlugin("plugin-five"), undefined);
  assert.equal(store.size(), 63);
  store.takeUpdate();
  store.remove("plugin-four", "key-1");
  const update = store.takeUpdate();
  assert.deepEqual(update.removed, [{ pluginId: "plugin-four", key: "key-1" }]);
  assert.equal(update.added.length, 0);
  assert.equal(update.updated.length, 0);
});
