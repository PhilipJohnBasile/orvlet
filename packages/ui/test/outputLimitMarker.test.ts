import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import en from "../src/i18n/locales/en-US-task-routing.js";

const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

test("outputLimit notice strings exist and the marker is wired to Continue", () => {
  assert.match(en["chat.outputLimit.notice"], /output limit/);
  assert.equal(en["chat.outputLimit.continue"], "Continue");
  assert.match(src("../src/v4/ConversationRowView.tsx"), /case "outputLimit"[\s\S]*onContinueAfterOutputLimit/);
  assert.match(src("../src/v4/conversationTurnFlowItems.ts"), /marker\.type === "outputLimit"/);
  assert.match(src("../src/v4/useSessionPaneRefusalHandlers.ts"), /OUTPUT_LIMIT_CONTINUE_PROMPT/);
});
