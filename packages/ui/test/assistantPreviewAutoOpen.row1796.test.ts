// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/assistantPreviewAutoOpen.row1796.test.ts
// Row 1796 (specs/document-skills.md, "Automatic previews"): with the setting on, a completed task's
// document, spreadsheet, slide deck or PDF opens in the preview pane; nothing else does.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { AssistantPreviewCard } from "../src/lib/assistantPreviewCards.js";
import { AUTO_PREVIEW_FILE_KINDS, buildAutoPreviewOpenRequest } from "../src/lib/assistantPreviewAutoOpen.js";
import { DEFAULT_FILE_EDITOR_SETTINGS, normalizeFileEditorSettings } from "../src/lib/fileEditorSettings.js";
import {
  advanceAssistantPreviewPptxAutoOpenGate,
  createAssistantPreviewPptxAutoOpenGateState,
} from "../src/v4/assistantPreviewPptxAutoOpen.js";

const file = (kind: "docx" | "xlsx" | "pptx" | "pdf" | "video" | "audio", path: string): AssistantPreviewCard => ({
  id: `file:${kind}:${path}`,
  type: "file",
  kind,
  title: path.split("/").at(-1)!,
  subtitleId: `chat.previewCards.${kind}`,
  path,
});
const markdown: AssistantPreviewCard = { id: "m", type: "markdown", kind: "markdown", title: "n.md", subtitleId: "chat.previewCards.markdown", path: "/p/n.md" };
const website: AssistantPreviewCard = { id: "w", type: "website", title: "site", subtitleId: "chat.previewCards.website", url: "http://localhost:3000" };
const scope = { workspacePath: "/p", workspaceIdentity: "remote:ssh:h:/p", workspaceRemoteSessionId: "s1" };

test("a document, spreadsheet, slide deck and PDF open; other cards never do", () => {
  const cards = [file("docx", "/p/a.docx"), file("xlsx", "/p/b.xlsx"), file("pptx", "/p/c.pptx"), file("pdf", "/p/d.pdf"), file("video", "/p/e.mp4"), file("audio", "/p/f.mp3"), markdown, website];
  const request = buildAutoPreviewOpenRequest(cards, "turn-1", scope, true);
  assert.deepEqual(AUTO_PREVIEW_FILE_KINDS, ["docx", "xlsx", "pptx", "pdf"]);
  assert.deepEqual(request?.sources.map((source) => (source.type === "file" ? source.path : null)), ["/p/a.docx", "/p/b.xlsx", "/p/c.pptx", "/p/d.pdf"]);
});

test("each source keeps the task's workspace path, remote identity and remote session", () => {
  const request = buildAutoPreviewOpenRequest([file("pdf", "/p/d.pdf")], "k", scope, true);
  assert.deepEqual(request?.sources[0], { type: "file", title: "d.pdf", path: "/p/d.pdf", workspacePath: "/p", workspaceIdentity: "remote:ssh:h:/p", workspaceRemoteSessionId: "s1" });
});

test("Automatic previews off, or no previewable file, opens nothing", () => {
  assert.equal(buildAutoPreviewOpenRequest([file("docx", "/p/a.docx")], "k", scope, false), null);
  assert.equal(buildAutoPreviewOpenRequest([markdown, website, file("video", "/p/e.mp4")], "k", scope, true), null);
});

test("the request key follows the final cards, so a late stat result is a new request", () => {
  const first = buildAutoPreviewOpenRequest([file("docx", "/p/a.docx")], "k", scope, true)!;
  const same = buildAutoPreviewOpenRequest([file("docx", "/p/a.docx")], "k", scope, true)!;
  const more = buildAutoPreviewOpenRequest([file("docx", "/p/a.docx"), file("pdf", "/p/d.pdf")], "k", scope, true)!;
  assert.equal(first.key, same.key);
  assert.notEqual(first.key, more.key);
});

test("the setting is on by default, tolerates old stored values and can be turned off", () => {
  assert.equal(DEFAULT_FILE_EDITOR_SETTINGS.autoPreviewGeneratedFiles, true);
  assert.equal(normalizeFileEditorSettings({ vimMode: true }).autoPreviewGeneratedFiles, true);
  assert.equal(normalizeFileEditorSettings({ autoPreviewGeneratedFiles: false }).autoPreviewGeneratedFiles, false);
});

test("the pane targets a turn only after it saw the task run, and not when the setting is off", () => {
  const completed = { turnId: "t1", rowId: 5 };
  let state = createAssistantPreviewPptxAutoOpenGateState();
  let result = advanceAssistantPreviewPptxAutoOpenGate(state, { enabled: true, scopeKey: "w\0s", phase: "completedSuccess", completedTurn: completed });
  assert.equal(result.target, undefined, "an already finished task opens nothing");
  state = result.state;
  result = advanceAssistantPreviewPptxAutoOpenGate(state, { enabled: true, scopeKey: "w\0s", phase: "running", completedTurn: null });
  state = result.state;
  result = advanceAssistantPreviewPptxAutoOpenGate(state, { enabled: true, scopeKey: "w\0s", phase: "completedSuccess", completedTurn: completed });
  assert.equal(result.target?.turnId, "t1");
  const off = advanceAssistantPreviewPptxAutoOpenGate(state, { enabled: false, scopeKey: "w\0s", phase: "completedSuccess", completedTurn: completed });
  assert.equal(off.target, null);
});

test("the pane passes the setting to the gate and the cards", () => {
  const pane = readFileSync(new URL("../src/v4/SessionPane.tsx", import.meta.url), "utf8");
  assert.match(pane, /onAutoOpenAssistantPptx && focused && sessionId && autoPreviewEnabled/);
  const cards = readFileSync(new URL("../src/AssistantPreviewCards.tsx", import.meta.url), "utf8");
  assert.match(cards, /buildAutoPreviewOpenRequest\(/);
  const settings = readFileSync(new URL("../src/settings/FileEditorSettingsGroup.tsx", import.meta.url), "utf8");
  assert.match(settings, /toggle\("autoPreviewGeneratedFiles", "Automatic previews"/);
});
