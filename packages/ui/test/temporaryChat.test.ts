// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
// specs/temporary-chat.md: only the exact draft is temporary; a chat is discarded after it was shown and left.
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import {
  isTemporaryDraft,
  reconcileTemporaryChats,
  temporaryChatWorkspaceKey,
  type TemporaryChatSession,
} from "../src/store/temporaryChatStore.js";

test("only the draft New Temporary Chat opened is temporary", () => {
  const key = temporaryChatWorkspaceKey("/p", "  ");
  assert.equal(key, "/p");
  assert.equal(temporaryChatWorkspaceKey("/p", "remote:ssh:host:/p"), "remote:ssh:host:/p");
  const marks = { [key]: 4 };
  assert.equal(isTemporaryDraft(marks, key, 4), true);
  // Any later New Task draft bumps the version.
  assert.equal(isTemporaryDraft(marks, key, 5), false);
  assert.equal(isTemporaryDraft(marks, "/other", 4), false);
});

test("a chat is discarded only after it was shown and left", () => {
  const session = (sessionId: string, shown?: boolean): TemporaryChatSession => ({
    sessionId,
    workspacePath: "/p",
    discard: async () => {},
    ...(shown ? { shown } : {}),
  });
  const sessions = {
    fresh: session("fresh"),
    open: session("open", true),
    left: session("left", true),
  };
  const result = reconcileTemporaryChats(sessions, () => "open");
  assert.deepEqual(result.show, []);
  assert.deepEqual(
    result.discard.map((item) => item.sessionId),
    ["left"],
  );
  // The creation reply can arrive before the workspace switches: an unshown chat is kept.
  assert.equal(result.discard.some((item) => item.sessionId === "fresh"), false);
  assert.deepEqual(reconcileTemporaryChats({ fresh: session("fresh") }, () => "fresh").show, ["fresh"]);
});

test("temporary chat copy exists", () => {
  const messages = enUS as Record<string, string>;
  for (const id of [
    "temporaryChat.badge",
    "temporaryChat.bannerText",
    "temporaryChat.leaveTitle",
    "temporaryChat.discard",
    "quickPick.command.newTemporaryTask",
  ]) {
    assert.ok(messages[id], id);
  }
});
