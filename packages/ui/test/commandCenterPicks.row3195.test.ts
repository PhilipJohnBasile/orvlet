import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMAND_CENTER_PICKS_KEY, pickKey, rankByPicks, readPicks, recordPick } from "../src/command-center/commandCenterPicks.js";

function memory() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };
}
const DAY = 24 * 60 * 60 * 1000;

test("row 3195: picked threads rank first, unpicked keep their order", () => {
  const store = memory();
  const items = ["a", "b", "c", "d"];
  const key = (id: string) => pickKey("/w", id);
  recordPick(key("c"), 1000, store);
  assert.deepEqual(rankByPicks(items, key, 1000, store), ["c", "a", "b", "d"]);
  recordPick(key("d"), 2000, store);
  recordPick(key("d"), 3000, store);
  assert.deepEqual(rankByPicks(items, key, 3000, store), ["d", "c", "a", "b"]);
});

test("row 3195: points fade, so an old frequent pick yields to a recent one", () => {
  const store = memory();
  const key = (id: string) => pickKey("/w", id);
  for (let i = 0; i < 3; i += 1) recordPick(key("old"), 0, store);
  recordPick(key("new"), 30 * DAY, store);
  assert.deepEqual(rankByPicks(["old", "new"], key, 30 * DAY, store), ["new", "old"]);
  assert.ok(store.getItem(COMMAND_CENTER_PICKS_KEY));
  store.setItem(COMMAND_CENTER_PICKS_KEY, "nope");
  assert.deepEqual(readPicks(store), []);
});
