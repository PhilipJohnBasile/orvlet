// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/recoverableTaskDelete.row2055.test.ts
// Recoverable chat deletes (specs/recoverable-deletes.md): the Trash holds the record before the chat is deleted,
// the chat takes no input while it moves, and a failed move leaves the chat exactly as it was.
import assert from "node:assert/strict";
import test from "node:test";
import { isTaskDeleting, taskDeletionKey } from "../src/lib/taskDeletionGuard.js";
import { deleteTaskRecoverably, resolveDeleteMode } from "../src/lib/recoverableTaskDelete.js";

const TARGET = { workspacePath: "/w", taskId: "t1" };
const ROWS = [
  { kind: "userInput", rowId: 1, turnId: "turn-1", productTurnId: "turn-1", text: "hello", origin: "realUser", createdAt: 1, createdAtSeq: 1, state: "done" },
] as never;

function platform(result: { ok: true } | { ok: false; message: string }, log: string[], during?: () => void) {
  return {
    trashTaskRecord: async (request: { fileName: string; text: string }) => {
      log.push(`trash:${request.fileName}`);
      during?.();
      return result;
    },
  };
}

test("the Trash holds the record first; the chat is deleted only after, and takes no input while it moves", async () => {
  const log: string[] = [];
  let guardedDuringMove = false;
  const result = await deleteTaskRecoverably({
    target: TARGET,
    title: "Fix the parser",
    mode: "trash",
    platform: platform({ ok: true }, log, () => {
      guardedDuringMove = isTaskDeleting(taskDeletionKey(TARGET));
    }),
    agentService: undefined,
    readRows: async () => ROWS,
    deleteTask: async () => void log.push("delete"),
  });
  assert.deepEqual(result, { ok: true, mode: "trash" });
  assert.deepEqual(log, ["trash:Fix the parser (Orvlet chat).orvlet-task.json", "delete"]);
  assert.equal(guardedDuringMove, true, "input is blocked while the move runs");
  assert.equal(isTaskDeleting(taskDeletionKey(TARGET)), false, "input is allowed again afterwards");
});

test("a Trash that does not take the record leaves the chat as it was: not deleted, input allowed again", async () => {
  const log: string[] = [];
  const result = await deleteTaskRecoverably({
    target: TARGET,
    title: "Keep me",
    mode: "trash",
    platform: platform({ ok: false, message: "The Trash is full." }, log),
    agentService: undefined,
    readRows: async () => ROWS,
    deleteTask: async () => void log.push("delete"),
  });
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.message, /Trash is full.*not deleted/u);
  assert.deepEqual(log, ["trash:Keep me (Orvlet chat).orvlet-task.json"], "the chat was never deleted");
  assert.equal(isTaskDeleting(taskDeletionKey(TARGET)), false);
});

test("a chat that cannot be read, or a move that throws, is not deleted either", async () => {
  const log: string[] = [];
  const unreadable = await deleteTaskRecoverably({
    target: TARGET,
    title: "x",
    mode: "trash",
    platform: platform({ ok: true }, log),
    agentService: undefined,
    readRows: async () => null,
    deleteTask: async () => void log.push("delete"),
  });
  assert.equal(unreadable.ok, false);
  const throwing = await deleteTaskRecoverably({
    target: TARGET,
    title: "x",
    mode: "trash",
    platform: { trashTaskRecord: async () => { throw new Error("ipc closed"); } },
    agentService: undefined,
    readRows: async () => ROWS,
    deleteTask: async () => void log.push("delete"),
  });
  assert.equal(throwing.ok, false);
  assert.deepEqual(log, [], "nothing reached the Trash or the delete");
  assert.equal(isTaskDeleting(taskDeletionKey(TARGET)), false);
});

test("secure wipe skips the Trash and deletes directly", async () => {
  const log: string[] = [];
  const result = await deleteTaskRecoverably({
    target: TARGET,
    title: "wipe",
    mode: "wipe",
    platform: platform({ ok: true }, log),
    agentService: undefined,
    deleteTask: async () => void log.push("delete"),
  });
  assert.deepEqual(result, { ok: true, mode: "wipe" });
  assert.deepEqual(log, ["delete"], "no Trash copy");
});

test("the mode is the Trash unless secure wipe is on or the platform has no Trash", () => {
  const withTrash = { trashTaskRecord: async () => ({ ok: true as const }) };
  assert.equal(resolveDeleteMode(false, withTrash), "trash");
  assert.equal(resolveDeleteMode(true, withTrash), "wipe");
  assert.equal(resolveDeleteMode(false, {}), "wipe");
  assert.equal(resolveDeleteMode(false, null), "wipe");
});
