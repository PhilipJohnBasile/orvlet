// Run with: pnpm exec tsx --test test/promptHistoryTaskDeletion.test.ts (from packages/ui)
// Composer recall and task deletion (specs/task-history-deletion.md, row 1511): each recalled prompt
// is tagged with the task it was sent to; deleting that task removes its prompts from recall in
// every project, and untagged entries saved before tagging stay.
import assert from "node:assert/strict";
import test from "node:test";
import {
  forgetPromptHistoryOfTasks,
  markPromptAwaitingTask,
  tagPromptsAwaitingTask,
  persistPromptHistoryEntries,
  readPromptHistoryEntries,
} from "../src/lib/promptHistoryStorage.ts";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    raw: values,
  };
}

test("deleting a task removes the prompts sent to it from recall in every project; other entries stay", () => {
  const storage = memoryStorage({ "orvlet-chat-prompt-history:/b": JSON.stringify(["legacy prompt"]) });
  persistPromptHistoryEntries("/a", ["first prompt"], storage, "task-1");
  persistPromptHistoryEntries("/a", ["first prompt", "secret prompt"], storage, "task-2");
  persistPromptHistoryEntries("/a", ["first prompt", "secret prompt", "third prompt"], storage, "task-1");
  persistPromptHistoryEntries("/b", ["legacy prompt", "secret prompt again"], storage, "task-2");
  assert.deepEqual(readPromptHistoryEntries("/a", storage), ["first prompt", "secret prompt", "third prompt"]);

  forgetPromptHistoryOfTasks(["task-2"], storage);
  assert.deepEqual(readPromptHistoryEntries("/a", storage), ["first prompt", "third prompt"]);
  assert.deepEqual(readPromptHistoryEntries("/b", storage), ["legacy prompt"]);
  assert.equal([...storage.raw.values()].some((value) => value.includes("secret")), false, "no stored copy remains");
  // An entry without a task (sent before tagging, or with no task known) stays.
  forgetPromptHistoryOfTasks(["task-1"], storage);
  assert.deepEqual(readPromptHistoryEntries("/a", storage), []);
  assert.deepEqual(readPromptHistoryEntries("/b", storage), ["legacy prompt"]);
});

test("a prompt sent from a draft before its session existed is tagged when the task is created", () => {
  const storage = memoryStorage();
  persistPromptHistoryEntries("/d", ["older untagged"], storage);
  persistPromptHistoryEntries("/d", ["older untagged", "draft prompt"], storage);
  markPromptAwaitingTask("/d", "draft prompt");
  tagPromptsAwaitingTask("/d", "task-new", storage);
  forgetPromptHistoryOfTasks(["task-new"], storage);
  assert.deepEqual(readPromptHistoryEntries("/d", storage), ["older untagged"]);
});
