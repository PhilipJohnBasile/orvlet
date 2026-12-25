// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/reasoningDisplay.test.ts
// specs/transcript-views.md "Reasoning display" and "Reasoning summaries".
import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsSchema, reasoningFormatFromProviderMetadata } from "@orvlet/shared";
import enUS from "../src/i18n/locales/en-US.js";
import {
  REASONING_DISPLAY_STORAGE_KEY,
  REASONING_DISPLAY_STORAGE_MAX_ENTRIES,
  effectiveReasoningDisplay,
  readStoredReasoningDisplay,
  reasoningDisplaySettingsPatch,
  resolveReasoningDisplaySetting,
  writeStoredReasoningDisplay,
} from "../src/v4/reasoningDisplay.js";
import { isConversationReasoningRowVisible } from "../src/v4/conversationRowContext.js";
import type { TranscriptViewStorage } from "../src/v4/transcriptViews.js";

test("the setting migrates from the former Show reasoning switch without resetting anything", () => {
  assert.equal(resolveReasoningDisplaySetting(undefined), "collapsed");
  assert.equal(resolveReasoningDisplaySetting({}), "collapsed");
  assert.equal(resolveReasoningDisplaySetting({ messageStreamShowReasoning: true }), "collapsed");
  assert.equal(resolveReasoningDisplaySetting({ messageStreamShowReasoning: false }), "hidden");
  assert.equal(resolveReasoningDisplaySetting({ messageStreamShowReasoning: false, reasoningDisplay: "expanded" }), "expanded");
  assert.equal(resolveReasoningDisplaySetting({ reasoningDisplay: "loud" }), "collapsed");
  // The schema keeps an absent value absent (so the old switch decides) and drops an invalid one.
  assert.equal(appSettingsSchema.parse({}).reasoningDisplay, undefined);
  assert.equal(appSettingsSchema.parse({ reasoningDisplay: "hidden" }).reasoningDisplay, "hidden");
  assert.equal(appSettingsSchema.parse({ reasoningDisplay: "loud" }).reasoningDisplay, undefined);
  // Changing the display also writes the old key, so an older build agrees.
  assert.deepEqual(reasoningDisplaySettingsPatch("hidden"), { reasoningDisplay: "hidden", messageStreamShowReasoning: false });
  assert.deepEqual(reasoningDisplaySettingsPatch("expanded"), { reasoningDisplay: "expanded", messageStreamShowReasoning: true });
});

test("each view applies the display: Thinking always expands, Verbose always shows", () => {
  for (const display of ["expanded", "collapsed", "hidden"] as const) {
    assert.equal(effectiveReasoningDisplay("thinking", display), "expanded");
    assert.equal(effectiveReasoningDisplay("normal", display), display);
    assert.equal(effectiveReasoningDisplay("summary", display), display);
  }
  assert.equal(effectiveReasoningDisplay("verbose", "hidden"), "collapsed");
  assert.equal(effectiveReasoningDisplay("verbose", "expanded"), "expanded");
});

test("Hidden hides even the first reasoning block of a turn", () => {
  assert.equal(isConversationReasoningRowVisible(3, { messageStreamShowReasoning: false, messageStreamFirstReasoningRowId: 3 }), true);
  assert.equal(
    isConversationReasoningRowVisible(3, { messageStreamShowReasoning: false, messageStreamFirstReasoningRowId: 3, reasoningDisplay: "hidden" }),
    false,
  );
  assert.equal(isConversationReasoningRowVisible(4, { messageStreamShowReasoning: true, reasoningDisplay: "collapsed" }), true);
});

function memoryStorage(): TranscriptViewStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

test("a task's display is stored per workspace key and task; Use default removes it; the list is capped", () => {
  const storage = memoryStorage();
  assert.equal(writeStoredReasoningDisplay(storage, "/p", "sess_a", "hidden"), true);
  assert.equal(readStoredReasoningDisplay(storage, "/p", "sess_a"), "hidden");
  assert.equal(readStoredReasoningDisplay(storage, "remote:ssh:h:/p", "sess_a"), undefined);
  writeStoredReasoningDisplay(storage, "/p", "sess_a", null);
  assert.equal(readStoredReasoningDisplay(storage, "/p", "sess_a"), undefined);
  for (let index = 0; index < REASONING_DISPLAY_STORAGE_MAX_ENTRIES + 3; index++) {
    writeStoredReasoningDisplay(storage, "/p", `s${index}`, "expanded");
  }
  const stored = JSON.parse(storage.data.get(REASONING_DISPLAY_STORAGE_KEY) ?? "[]") as unknown[];
  assert.equal(stored.length, REASONING_DISPLAY_STORAGE_MAX_ENTRIES);
  const broken: TranscriptViewStorage = { getItem: () => "{", setItem: () => { throw new Error("quota"); } };
  assert.equal(readStoredReasoningDisplay(broken, "/p", "s"), undefined);
  assert.equal(writeStoredReasoningDisplay(broken, "/p", "s", "hidden"), false);
});

test("OpenAI Responses reasoning items are summaries; other reasoning is not labeled", () => {
  assert.equal(reasoningFormatFromProviderMetadata({ openai: { itemId: "rs_abc123", reasoningEncryptedContent: "x" } }), "summary");
  assert.equal(reasoningFormatFromProviderMetadata({ myprovider: { itemId: "rs_9" } }), "summary");
  assert.equal(reasoningFormatFromProviderMetadata({ anthropic: { signature: "sig" } }), undefined);
  assert.equal(reasoningFormatFromProviderMetadata({ openai: { itemId: "msg_1" } }), undefined);
  assert.equal(reasoningFormatFromProviderMetadata(undefined), undefined);
});

test("every new string exists in English", () => {
  const messages = enUS as Record<string, string>;
  for (const id of [
    "reasoningDisplay.menuLabel",
    "reasoningDisplay.option.expanded",
    "reasoningDisplay.option.collapsed",
    "reasoningDisplay.option.hidden",
    "reasoningDisplay.useDefault",
    "reasoningDisplay.summaryLabel",
    "reasoningDisplay.summaryNote",
    "transcriptViews.view.thinking",
    "transcriptViews.description.thinking",
    "interruptedTurn.title",
    "interruptedTurn.reason.ended",
    "interruptedTurn.reason.sleep",
    "interruptedTurn.reason.network",
    "interruptedTurn.resume",
    "interruptedTurn.discard",
    "advisor.picker.titleOff",
    "advisor.tool.usage",
  ]) {
    assert.ok(messages[id], id);
  }
});
