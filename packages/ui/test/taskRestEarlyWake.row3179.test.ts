// Row 3179 (specs/settle-snooze.md): a snoozed task wakes early for an approval, a question, a failure
// or a newer user message, and Undo of a rest action restores the pin at its exact Space position.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskRestEarlyWake.row3179.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeTaskRest, snoozeEarlyWakeReason, useTaskRestStore } from "../src/sidebar-tasks/taskRest.ts";
import { buildPinnedTaskKey, restorePinnedTaskKey, useSidebarSpacesStore } from "../src/sidebar-tasks/spaces.ts";

const snoozed = { snoozedAt: 1_000, snoozedUntil: 99_000, snoozeReason: "time" as const };

test("row 3179: only a snoozed task wakes early, for waiting, failure or a newer user message", () => {
  assert.equal(snoozeEarlyWakeReason(undefined, { attentionLevel: "waiting" }), null);
  assert.equal(snoozeEarlyWakeReason({ settledAt: 5 }, { attentionLevel: "waiting" }), null);
  assert.equal(snoozeEarlyWakeReason(snoozed, { attentionLevel: "waiting" }), "attention");
  assert.equal(snoozeEarlyWakeReason(snoozed, { attentionLevel: "error" }), "attention");
  assert.equal(snoozeEarlyWakeReason(snoozed, { attentionLevel: "unread" }), null);
  assert.equal(snoozeEarlyWakeReason(snoozed, { attentionLevel: "none" }), null);
  assert.equal(snoozeEarlyWakeReason(snoozed, { attentionLevel: "none", lastUserMessageAt: 2_000 }), "user-message");
  assert.equal(snoozeEarlyWakeReason(snoozed, { attentionLevel: "none", lastUserMessageAt: 1_000 }), null);
  assert.equal(snoozeEarlyWakeReason(snoozed, { attentionLevel: "none", lastUserMessageAt: 500 }), null);
});

test("row 3179: a snooze stored before snoozedAt existed wakes early for attention only", () => {
  const legacy = { snoozedUntil: 99_000, snoozeReason: "time" as const };
  assert.equal(snoozeEarlyWakeReason(legacy, { attentionLevel: "waiting" }), "attention");
  assert.equal(snoozeEarlyWakeReason(legacy, { attentionLevel: "none", lastUserMessageAt: 50_000 }), null);
});

test("row 3179: snoozing records when it happened and the stored form keeps it only with a wake time", () => {
  const key = "/work/a::t-early";
  useTaskRestStore.getState().snooze(key, 99_000, "time", 1_000);
  assert.deepEqual(useTaskRestStore.getState().entries[key], { snoozedAt: 1_000, snoozedUntil: 99_000, snoozeReason: "time" });
  useTaskRestStore.getState().wake(key);
  assert.equal(useTaskRestStore.getState().entries[key], undefined);
  const clean = sanitizeTaskRest({ entries: { "a::b": { snoozedAt: 10 }, "a::c": { snoozedAt: 10, snoozedUntil: 20 } } });
  assert.equal(clean.entries["a::b"], undefined);
  assert.deepEqual(clean.entries["a::c"], { snoozedAt: 10, snoozedUntil: 20 });
});

test("row 3179: restoring a pinned key puts it back at its index and nowhere else", () => {
  assert.deepEqual(restorePinnedTaskKey(["a", "c"], "b", 1), ["a", "b", "c"]);
  assert.deepEqual(restorePinnedTaskKey(["a", "c"], "b", 0), ["b", "a", "c"]);
  assert.deepEqual(restorePinnedTaskKey(["a", "c"], "b", 99), ["a", "c", "b"]);
  assert.deepEqual(restorePinnedTaskKey(["a", "b", "c"], "b", 2), ["a", "c", "b"]);
  assert.deepEqual(restorePinnedTaskKey([], "b", 0), ["b"]);
  assert.equal(buildPinnedTaskKey("/work/a", "t1"), "/work/a:t1");
  assert.equal(buildPinnedTaskKey("/work/a", "t1", "remote:ssh:box:/work/a"), "remote:ssh:box:/work/a:t1");
});

test("row 3179: the Space store drops an unpinned key on sync and Undo restore returns its place", () => {
  const store = useSidebarSpacesStore.getState();
  const id = store.createSpace("Pin restore check");
  assert.ok(id);
  const entries = (keys: string[]) => keys.map((key) => ({ key, title: key }));
  useSidebarSpacesStore.getState().syncPinnedTasks(id, entries(["w:a", "w:b", "w:c"]));
  const space = () => useSidebarSpacesStore.getState().spaces.find((candidate) => candidate.id === id);
  assert.deepEqual(space()?.pinnedTasks, ["w:a", "w:b", "w:c"]);
  // Settling unpins w:b; the next sync drops its key, as a plain unpin does.
  useSidebarSpacesStore.getState().syncPinnedTasks(id, entries(["w:a", "w:c"]));
  assert.deepEqual(space()?.pinnedTasks, ["w:a", "w:c"]);
  // Undo re-pins and restores the remembered index with the title.
  useSidebarSpacesStore.getState().restorePinnedTask(id, "w:b", 1, "Task B");
  assert.deepEqual(space()?.pinnedTasks, ["w:a", "w:b", "w:c"]);
  assert.equal(space()?.pinnedTaskTitles?.["w:b"], "Task B");
  useSidebarSpacesStore.getState().deleteSpace(id);
});
