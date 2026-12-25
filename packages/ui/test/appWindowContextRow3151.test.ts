// Row 3151 (specs/appshots.md, "Include app text"): the captured window text round-trips through
// the prompt blocks losslessly, coexists with the other context categories, reaches the composer
// as a chip payload from the intake, and survives a draft stash.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPromptWithAppWindowContexts,
  parsePromptAppWindowContexts,
  isAppWindowContextPayload,
  type AppWindowContextComposerAttachment,
} from "../src/lib/appWindowContext.js";
import {
  parseComposerPromptContexts,
  serializeComposerPromptContexts,
  countComposerPromptContexts,
} from "../src/v4/composer/composerPromptContexts.js";
import { handleAppshotDeliveryWithContexts } from "../src/root/useAppshotIntake.js";
import { sanitizeStashContexts } from "../src/v4/composer/promptStashStore.js";

const workspace = { workspacePath: "/work/demo", workspaceIdentity: "id-demo" };

function context(overrides: Partial<AppWindowContextComposerAttachment> = {}): AppWindowContextComposerAttachment {
  return {
    id: "cap-1",
    app: "Preview",
    windowTitle: "chart.png",
    capturedAt: 1_700_000_000_000,
    text: '- window "chart.png"\n  - button "Zoom In"',
    ...overrides,
  };
}

test("the app text block serializes and parses back losslessly", () => {
  const original = context();
  const prompt = buildPromptWithAppWindowContexts("what is in this window?", [original]);
  assert.ok(prompt.includes("what is in this window?"));
  assert.ok(prompt.includes('<app_window_text app="Preview" window="chart.png">'));
  assert.ok(prompt.includes('This is the accessibility text of the "Preview" window'));
  const parsed = parsePromptAppWindowContexts(prompt);
  assert.equal(parsed.visibleContent, "what is in this window?");
  assert.equal(parsed.appWindowContexts.length, 1);
  const restored = parsed.appWindowContexts[0];
  assert.equal(restored?.app, "Preview");
  assert.equal(restored?.windowTitle, "chart.png");
  assert.equal(restored?.text, original.text);
});

test("quotes in the app name cannot break the block attributes", () => {
  const prompt = buildPromptWithAppWindowContexts("hi", [context({ app: 'a"b', text: "keep" })]);
  const parsed = parsePromptAppWindowContexts(prompt);
  assert.equal(parsed.appWindowContexts.length, 1, "the block still closes");
  assert.ok(parsed.appWindowContexts[0]?.text.includes("keep"));
});

test("a malformed block stays visible instead of swallowing the message", () => {
  const broken = "look\n<app_window_text app=\"Preview\">\nunclosed";
  const parsed = parsePromptAppWindowContexts(broken);
  assert.equal(parsed.appWindowContexts.length, 0);
  assert.equal(parsed.visibleContent, broken);
});

test("the composer round-trip keeps app text with terminal selections and file-free text", () => {
  const contexts = {
    codeComments: [],
    conversationSelections: [],
    webElements: [],
    pptxElements: [],
    terminalSelections: [
      { tabTitle: "zsh", terminalId: "t1", clipped: false, text: "git status" },
    ],
    appWindowContexts: [context()],
  };
  const prompt = serializeComposerPromptContexts("compare these", contexts);
  assert.equal(countComposerPromptContexts(contexts), 2);
  const parsed = parseComposerPromptContexts(prompt, workspace);
  assert.equal(parsed.visibleContent, "compare these");
  assert.equal(parsed.terminalSelections.length, 1);
  assert.equal(parsed.terminalSelections[0]?.text, "git status");
  assert.equal(parsed.appWindowContexts.length, 1);
  assert.equal(parsed.appWindowContexts[0]?.text, '- window "chart.png"\n  - button "Zoom In"');
  // Re-editing and sending again keeps both blocks.
  const reserialized = serializeComposerPromptContexts(parsed.visibleContent, {
    ...contexts,
    terminalSelections: parsed.terminalSelections,
    appWindowContexts: parsed.appWindowContexts,
  });
  const reparsed = parseComposerPromptContexts(reserialized, workspace);
  assert.equal(reparsed.appWindowContexts.length, 1);
  assert.equal(reparsed.terminalSelections.length, 1);
});

test("an attached capture hands its text to the composer once, with the clipped flag", () => {
  const contexts: Array<{ id?: string; app: string; clipped?: boolean; text: string }> = [];
  const delivery = {
    ok: true as const,
    app: "Preview",
    windowTitle: "chart.png",
    mimeType: "image/jpeg" as const,
    data: "QUJD",
    width: 3,
    height: 1,
    capturedAt: 5,
    appText: '- window "chart.png"\n… text truncated',
  };
  const outcome = handleAppshotDeliveryWithContexts(
    delivery,
    "p1",
    () => true,
    (contextPayload) => {
      contexts.push(contextPayload);
      return true;
    },
  );
  assert.deepEqual(outcome, { kind: "attached" });
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0]?.id, "p1");
  assert.equal(contexts[0]?.app, "Preview");
  assert.equal(contexts[0]?.clipped, true, "the truncation marker becomes the chip's clipped flag");
  assert.ok(isAppWindowContextPayload(contexts[0]));
});

test("no image means no text chip, and without appText nothing is dispatched", () => {
  const dispatched: unknown[] = [];
  const add = (payload: { app: string }) => {
    dispatched.push(payload);
    return true;
  };
  const noComposer = handleAppshotDeliveryWithContexts(
    { ok: true, app: "Preview", mimeType: "image/png", data: "QUJD", width: 3, height: 1, capturedAt: 0, appText: "- window" },
    "p2",
    () => false,
    add as never,
  );
  assert.deepEqual(noComposer, { kind: "no-composer" });
  assert.equal(dispatched.length, 0, "the text only follows an attached image");
  handleAppshotDeliveryWithContexts(
    { ok: true, app: "Preview", mimeType: "image/png", data: "QUJD", width: 3, height: 1, capturedAt: 0 },
    "p3",
    () => true,
    add as never,
  );
  assert.equal(dispatched.length, 0, "no text, nothing dispatched");
  handleAppshotDeliveryWithContexts(
    { ok: false, code: "no_window" },
    "p4",
    () => true,
    add as never,
  );
  assert.equal(dispatched.length, 0);
});

test("the stash keeps app-window texts and drops junk entries", () => {
  const kept = sanitizeStashContexts({
    codeComments: [],
    webElements: [],
    appWindowContexts: [
      { id: "a", app: "Preview", capturedAt: 1, text: "- window" },
      { app: "Preview", capturedAt: 1, text: "- window" },
      "not an object",
    ],
  });
  assert.equal(kept?.appWindowContexts?.length, 1, "only the shaped entry survives");
  assert.equal((kept?.appWindowContexts?.[0] as { id?: string } | undefined)?.id, "a");
  assert.equal(
    sanitizeStashContexts({ codeComments: [], webElements: [], appWindowContexts: [] }),
    undefined,
    "nothing kept means no contexts entry",
  );
});
