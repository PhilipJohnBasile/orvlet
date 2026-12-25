// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/editEarlierPrompt.test.ts
// Editing an earlier prompt (specs/conversation-actions.md, "Edit a sent prompt"): the timeline
// counts the later turns an edit removes and whether they changed files; Reset chat + files is
// enabled from the edited turn and every later turn; and the tooltip and confirmation copy say
// exactly that.
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.ts";
import {
  computeLaterTurns,
  editEarlierPromptConfirmationIds,
  editWorkspaceRewindTooltipId,
  keepCopyOfLaterTurns,
  resolveEditWorkspaceRewindAvailability,
} from "../src/v4/editScope.ts";

const files = (count: number, state: "active" | "reverted" = "active") => ({ files: count, additions: 1, deletions: 0, state });
const unit = (turnId: string, fileChanges?: ReturnType<typeof files>, extra: { isRunning?: boolean; canRewindFiles?: boolean } = {}) => ({
  turnId,
  isRunning: extra.isRunning ?? false,
  header: {
    ...(fileChanges ? { fileChanges } : {}),
    actions: extra.canRewindFiles === false || !fileChanges ? {} : { canRewindFiles: true as const },
  },
});

test("later turns are counted per turn, with their file changes", () => {
  const units = [unit("t1"), unit("t2", files(2)), unit("t3"), unit("t4", files(1, "reverted"))];
  const later = computeLaterTurns(units as never, true);
  const scope = { canKeepCopy: true, running: false, rewindBlocked: false };
  assert.deepEqual(later.get("t1"), { count: 3, fileChanges: true, ...scope });
  assert.deepEqual(later.get("t2"), { count: 2, fileChanges: false, ...scope }, "t4's changes are already undone");
  assert.deepEqual(later.get("t4"), { count: 0, fileChanges: false, ...scope });
  assert.equal(computeLaterTurns(units as never, false).get("t1")?.canKeepCopy, false);
});

test("Reset chat + files is enabled from the edited turn and every later turn", () => {
  const units = [unit("t1"), unit("t2", files(2)), unit("t3")];
  const later = computeLaterTurns(units as never, true);
  // The first turn changed nothing itself, but a later one did: enabled, with the scope.
  assert.deepEqual(resolveEditWorkspaceRewindAvailability(units[0] as never, later.get("t1")), {
    enabled: true,
    reason: "available",
    laterTurnCount: 2,
    laterTurnsChangeFiles: true,
    canKeepCopy: true,
  });
  // The last turn has no changes and nothing follows it.
  assert.equal(resolveEditWorkspaceRewindAvailability(units[2] as never, later.get("t3")).reason, "noFiles");
  // A running turn and an own change without the projection's permission stay disabled.
  assert.equal(resolveEditWorkspaceRewindAvailability(unit("t9", files(1), { isRunning: true }) as never, undefined).reason, "running");
  assert.equal(
    resolveEditWorkspaceRewindAvailability(unit("t9", files(1), { canRewindFiles: false }) as never, undefined).reason,
    "unavailable",
  );
  assert.equal(resolveEditWorkspaceRewindAvailability(unit("t9", files(1, "reverted")) as never, undefined).reason, "reverted");
});

test("a copy that cannot be kept stops the edit and tells the user", async () => {
  const failures: string[] = [];
  const onFailure = (detail: string) => failures.push(detail);
  assert.equal(await keepCopyOfLaterTurns({ target: null, fork: async () => ({ status: "accepted" }), onFailure }), false);
  assert.equal(await keepCopyOfLaterTurns({ target: "r1", fork: async () => ({ status: "rejected", reasonCode: "stale" }), onFailure }), false);
  assert.equal(await keepCopyOfLaterTurns({ target: "r1", fork: async () => Promise.reject(new Error("host gone")), onFailure }), false);
  assert.deepEqual(failures, ["no forkable answer", "rejected stale", "host gone"]);
  const forked: string[] = [];
  assert.equal(await keepCopyOfLaterTurns({ target: "r1", fork: async (target) => (forked.push(target), { status: "accepted" }), onFailure }), true);
  assert.deepEqual(forked, ["r1"]);
  assert.equal(failures.length, 3, "a kept copy reports nothing");
  assert.match(enUS["chat.edit.earlier.copyFailed"] ?? "", /so the prompt was not edited/u);
});

test("Reset chat + files looks at every later turn, not only the edited one", () => {
  // The edited turn can be undone, but a later turn's changes cannot right now: the runtime would
  // refuse the whole rewind, so the button is disabled.
  const blocked = [unit("t1", files(1)), unit("t2", files(2), { canRewindFiles: false }), unit("t3")];
  const blockedLater = computeLaterTurns(blocked as never, true);
  assert.equal(blockedLater.get("t1")?.rewindBlocked, true);
  const blockedAvailability = resolveEditWorkspaceRewindAvailability(blocked[0] as never, blockedLater.get("t1"));
  assert.equal(blockedAvailability.reason, "unavailable");
  assert.match(enUS[editWorkspaceRewindTooltipId(blockedAvailability)] ?? "", /this turn or a later turn can't be undone/u);
  // Editing below the blocked turn is unaffected.
  assert.equal(resolveEditWorkspaceRewindAvailability(blocked[2] as never, blockedLater.get("t3")).reason, "noFiles");
  // A later turn that runs disables it too.
  const busy = [unit("t1", files(1)), unit("t2"), unit("t3", undefined, { isRunning: true })];
  const busyLater = computeLaterTurns(busy as never, true);
  assert.equal(resolveEditWorkspaceRewindAvailability(busy[0] as never, busyLater.get("t1")).reason, "running");
  assert.equal(resolveEditWorkspaceRewindAvailability(busy[1] as never, busyLater.get("t2")).reason, "running");
});

test("the tooltip and confirmation copy name the removed turns and the files", () => {
  const say = (id: string, count = 0) => (enUS[id] ?? id).replaceAll("{count}", String(count));
  const tip = (availability: Parameters<typeof editWorkspaceRewindTooltipId>[0]) =>
    say(editWorkspaceRewindTooltipId(availability), availability?.laterTurnCount ?? 0);
  assert.equal(tip({ enabled: true, reason: "available", laterTurnCount: 0 }), "Undo this turn's file changes, reset the conversation, and send");
  assert.equal(
    tip({ enabled: true, reason: "available", laterTurnCount: 3 }),
    "Undo the file changes of this turn and the 3 later turns, reset the conversation, and send",
  );
  assert.equal(
    tip({ enabled: true, reason: "available", laterTurnCount: 1 }),
    "Undo the file changes of this turn and the later turn, reset the conversation, and send",
  );
  assert.equal(tip({ enabled: false, reason: "noFiles", laterTurnCount: 2 }), "No reversible file changes in this turn or later turns");
  assert.equal(tip({ enabled: false, reason: "running", laterTurnCount: 2 }), "Wait for the current work to stop");

  const dialog = editEarlierPromptConfirmationIds({ laterTurnCount: 4, workspaceMode: "rewind", laterTurnsChangeFiles: true, keepCopy: true });
  assert.deepEqual(dialog.lines.map((id) => say(id, 4)), [
    "The 4 later turns will be removed from this task.",
    "Their file changes will be undone too.",
    "A copy of the current conversation is kept as a new task, so the removed turns are not lost.",
  ]);
  assert.equal(say(dialog.confirm, 4), "Edit and remove 4 turns");
  const single = editEarlierPromptConfirmationIds({ laterTurnCount: 1, workspaceMode: "preserve", laterTurnsChangeFiles: true, keepCopy: false });
  assert.deepEqual(single.lines.map((id) => say(id, 1)), [
    "The later turn will be removed from this task.",
    "Files stay as they are.",
    "The removed turns cannot be recovered, because this task has no finished answer to copy it from.",
  ]);
  assert.equal(say(single.confirm, 1), "Edit and remove 1 turn");
  for (const id of [...dialog.lines, ...single.lines, dialog.confirm, single.confirm]) assert.ok(enUS[id], id);
});
