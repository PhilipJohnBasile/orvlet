// Row 3139: terminal selections become their own inline chip rather than raw prompt markup, and a
// copied message carries them as Markdown. Run with:
//   cd packages/ui && ../../node_modules/.bin/tsx --test test/terminalSelectionContext.row3139.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPromptWithTerminalSelections,
  buildTerminalSelectionBlock,
  parsePromptTerminalSelections,
  type TerminalSelectionComposerAttachment,
} from "../src/lib/terminalSelectionContext.ts";
import { buildUserMessageCopyMarkdown, parseComposerPromptContexts } from "../src/v4/composer/composerPromptContexts.ts";
import { buildPromptWithCodeComments, type CodeCommentComposerAttachment } from "../src/lib/codeCommentContext.ts";
import { buildPromptWithWebElementContexts, type WebElementContextComposerAttachment } from "../src/lib/webElementContext.ts";
import { addPromptStash, listPromptStashes, PROMPT_STASH_STORAGE_KEY } from "../src/v4/composer/promptStashStore.ts";

const selection: TerminalSelectionComposerAttachment = {
  tabTitle: "Build",
  terminalId: "term-7",
  clipped: false,
  text: "error TS2322: Type 'string' is not assignable to type 'number'.",
};

test("row 3139: a terminal selection parses out of the prompt into its own chip data", () => {
  const prompt = buildPromptWithTerminalSelections("Why did this fail?", [selection]);
  const parsed = parseComposerPromptContexts(prompt, { workspacePath: "/work/project" });
  assert.equal(parsed.visibleContent, "Why did this fail?");
  assert.deepEqual(parsed.terminalSelections, [selection]);
  assert.doesNotMatch(parsed.visibleContent, /terminal_selection/u);
});

test("row 3139: parsing and serializing a message keeps the selection losslessly", () => {
  const prompt = buildPromptWithTerminalSelections("Why did this fail?", [selection]);
  const parsed = parseComposerPromptContexts(prompt, { workspacePath: "/work/project" });
  assert.equal(
    buildPromptWithTerminalSelections(parsed.visibleContent, parsed.terminalSelections),
    prompt,
  );
});

test("row 3139: two selections stay separate chips and a clipped selection says so", () => {
  const clipped: TerminalSelectionComposerAttachment = { ...selection, tabTitle: "Tests", terminalId: "term-8", clipped: true, text: "PASS row 1" };
  const parsed = parsePromptTerminalSelections(buildPromptWithTerminalSelections("Compare", [selection, clipped]));
  assert.equal(parsed.visibleContent, "Compare");
  assert.equal(parsed.terminalSelections.length, 2);
  assert.equal(parsed.terminalSelections[1]?.clipped, true);
  assert.match(buildTerminalSelectionBlock(parsed.terminalSelections[1]!), /clipped="true"/u);
});

test("row 3139: copying a message with contexts writes Markdown, not prompt markup", () => {
  const prompt = buildPromptWithTerminalSelections("Why did this fail?", [selection]);
  const parsed = parseComposerPromptContexts(prompt, { workspacePath: "/work/project" });
  const markdown = buildUserMessageCopyMarkdown(parsed.visibleContent, parsed);
  assert.match(markdown, /^Why did this fail\?/u);
  assert.match(markdown, /Terminal selection — Build/u);
  assert.match(markdown, /```text\nerror TS2322/u);
  assert.doesNotMatch(markdown, /<terminal_selection/u);
  assert.doesNotMatch(markdown, /This is text the user selected/u);
});

const codeComment: CodeCommentComposerAttachment = {
  id: "cc-1",
  workspacePath: "/work/project",
  sourcePath: "src/app.ts",
  sourceTitle: "app.ts",
  startLine: 10,
  endLine: 12,
  selectedText: "const x = compute();",
  comment: "This runs twice.",
};

const webElement: WebElementContextComposerAttachment = {
  id: "we-1",
  workspacePath: "/work/project",
  pageUrl: "https://example.invalid/pricing",
  pageTitle: "Pricing",
  tagName: "BUTTON",
  accessibleName: "Buy now",
  selector: "#buy",
  text: "Buy now",
  comment: "Make this stand out.",
  capturedAt: 1_700_000_000_000,
};

test("row 3139: copying a message renders review comments and picked elements as Markdown links", () => {
  const prompt = buildPromptWithWebElementContexts(buildPromptWithCodeComments("Please fix both.", [codeComment]), [webElement]);
  const parsed = parseComposerPromptContexts(prompt, { workspacePath: "/work/project" });
  assert.equal(parsed.visibleContent, "Please fix both.");
  assert.equal(parsed.codeComments.length, 1);
  assert.equal(parsed.webElements.length, 1);
  const markdown = buildUserMessageCopyMarkdown(parsed.visibleContent, parsed);
  assert.match(markdown, /\[app\.ts lines 10-12\]\(<src\/app\.ts>\)/u);
  assert.match(markdown, /const x = compute\(\);/u);
  assert.match(markdown, /This runs twice\./u);
  assert.match(markdown, /\[Pricing — Buy now\]\(https:\/\/example\.invalid\/pricing\)/u);
  assert.match(markdown, /Make this stand out\./u);
  assert.doesNotMatch(markdown, /# Code comments:/u);
  assert.doesNotMatch(markdown, /# Web page elements:/u);
  assert.doesNotMatch(markdown, /untrusted/u);
});

test("row 3139: a stash entry keeps code-comment and web-element chips and reads them back", () => {
  const data = new Map<string, string>();
  const store = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
  const webSnapshot = { ...webElement };
  delete (webSnapshot as { isCurrent?: unknown }).isCurrent;
  const entry = addPromptStash(
    { text: "draft with chips", attachments: [], contexts: { codeComments: [codeComment], webElements: [webSnapshot] } },
    1_700_000_000_000,
    store,
  );
  assert.ok(entry);
  assert.ok(data.has(PROMPT_STASH_STORAGE_KEY));
  const listed = listPromptStashes(store);
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0]?.contexts?.codeComments, [codeComment]);
  assert.equal(listed[0]?.contexts?.webElements[0]?.pageUrl, "https://example.invalid/pricing");
  assert.equal(listed[0]?.contexts?.webElements[0]?.comment, "Make this stand out.");
});

test("row 3139: a stash entry without contexts still reads (older stashes)", () => {
  const data = new Map<string, string>([
    [PROMPT_STASH_STORAGE_KEY, JSON.stringify([{ id: "old", savedAt: 1, text: "old draft", attachments: [], droppedAttachmentCount: 0 }])],
  ]);
  const store = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
  const listed = listPromptStashes(store);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.contexts, undefined);
});

test("row 3139: a malformed terminal block is left alone instead of swallowing the message", () => {
  const malformed = "Keep this\n<terminal_selection tab=\"Broken\">unterminated";
  const parsed = parsePromptTerminalSelections(malformed);
  assert.equal(parsed.visibleContent, malformed);
  assert.deepEqual(parsed.terminalSelections, []);
});
