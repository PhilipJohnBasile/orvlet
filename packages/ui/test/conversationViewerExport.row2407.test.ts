// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/conversationViewerExport.row2407.test.ts
// specs/conversation-export.md, "Interactive viewer" (row 2407): one self-contained HTML file with search,
// role filters, collapsible tool calls and diffs; no remote resource; the script really runs (jsdom).
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { buildConversationExport, conversationExportFileName } from "../src/lib/conversationExport.js";

const base = (rowId: number) => ({ rowId, turnId: "t1", createdAt: 1_000 + rowId, createdAtSeq: rowId });
const rows = [
  { ...base(1), kind: "turnHeader", origin: "userInput", state: "completedSuccess", startedAt: 1 },
  { ...base(2), kind: "userInput", origin: "realUser", text: "Deploy with key sk-proj-ABCDEFGHIJKLMNOPQRSTUV <script>alert(1)</script>" },
  { ...base(3), kind: "toolCall", toolCallId: "c1", toolName: "Bash", status: "success", inputText: "", input: { command: "ls" }, output: { text: "x" } },
  {
    ...base(4),
    kind: "toolCall",
    toolCallId: "c2",
    toolName: "Edit",
    status: "success",
    inputText: "",
    input: { file_path: "/work/app.ts" },
    output: { text: "", display: { kind: "file_diff", filePath: "/work/app.ts", additions: 1, deletions: 1, structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }] } },
  },
  { ...base(5), kind: "assistantText", text: "Edited the file.", state: "complete" },
] as unknown as ConversationRow[];

const build = (includeDiffs = true) =>
  buildConversationExport(rows, { format: "viewer", includeDiffs, title: "Viewer test", exportedAt: new Date("2026-10-31T10:00:00Z") });

test("the viewer is one file with no remote resource and a policy that only allows its own script", () => {
  const html = build();
  assert.doesNotMatch(html, /https?:\/\//u, "no address of any kind");
  assert.doesNotMatch(html, /<(link|img|iframe|object|embed|form)\b|src=|href=|@import|url\(/iu);
  const csp = /Content-Security-Policy" content="([^"]+)"/u.exec(html)?.[1] ?? "";
  assert.match(csp, /default-src 'none'/u);
  assert.doesNotMatch(csp, /connect-src|img-src|frame-src/u, "no connect, image or frame sources");
  const nonce = /script-src 'nonce-([A-Za-z0-9]+)'/u.exec(csp)?.[1];
  assert.ok(nonce && nonce.length >= 16, "a per-file nonce");
  assert.equal([...html.matchAll(/<script\b/gu)].length, 1, "exactly one script");
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  assert.notEqual(build().match(/nonce-([A-Za-z0-9]+)/u)?.[1], nonce, "the nonce differs per file");
  assert.doesNotMatch(html, /\b(fetch|XMLHttpRequest|WebSocket|eval|localStorage|sessionStorage|sendBeacon|location\s*=)\b/u, "the script reaches nothing outside the page");
});

test("text is escaped and redacted: a message cannot add a script or carry a credential", () => {
  const html = build();
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.doesNotMatch(html, /sk-proj-ABCDEFGHIJKLMNOPQRSTUV/u);
  const dom = new JSDOM(html);
  assert.equal(dom.window.document.querySelectorAll("script").length, 1);
});

test("file name ends in -viewer.html", () => {
  assert.equal(conversationExportFileName("Fix the build!", "viewer", new Date("2026-10-31T10:00:00Z")), "Fix-the-build-2026-10-31-viewer.html");
});

test("search, role filters, with-diffs and expand/collapse work in the page", () => {
  const dom = new JSDOM(build(), { runScripts: "dangerously" });
  const { document } = dom.window;
  const visible = () => [...document.querySelectorAll<HTMLElement>("[data-entry]")].filter((node) => !node.hidden).map((node) => node.getAttribute("data-entry"));
  const fire = (node: Element, type: string) => node.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
  assert.deepEqual(visible(), ["user", "tool", "tool", "assistant"]);
  assert.equal(document.getElementById("shown")!.textContent, "4 of 4 entries");

  const q = document.getElementById("q") as HTMLInputElement;
  q.value = "edited";
  fire(q, "input");
  assert.deepEqual(visible(), ["assistant"], "search matches text, case-insensitively");
  assert.equal(document.getElementById("shown")!.textContent, "1 of 4 entries");
  q.value = "";
  fire(q, "input");

  const toolBox = document.querySelector<HTMLInputElement>('[data-role-filter="tool"]')!;
  toolBox.checked = false;
  fire(toolBox, "change");
  assert.deepEqual(visible(), ["user", "assistant"], "tool calls hidden by the role filter");
  toolBox.checked = true;
  fire(toolBox, "change");

  const diffOnly = document.getElementById("diff-only") as HTMLInputElement;
  diffOnly.checked = true;
  fire(diffOnly, "change");
  assert.deepEqual(visible(), ["tool"], "only the tool call that carries a diff");
  diffOnly.checked = false;
  fire(diffOnly, "change");

  const details = [...document.querySelectorAll("details")];
  assert.equal(details.length, 2);
  document.getElementById("expand")!.dispatchEvent(new dom.window.Event("click"));
  assert.ok(details.every((node) => node.open));
  assert.ok(document.body.textContent!.includes("+new"), "the diff is inside the tool call");
  document.getElementById("collapse")!.dispatchEvent(new dom.window.Event("click"));
  assert.ok(details.every((node) => !node.open));
});

test("without the diffs option no tool call carries a diff and the with-diffs filter shows nothing", () => {
  const dom = new JSDOM(build(false), { runScripts: "dangerously" });
  const { document } = dom.window;
  const diffOnly = document.getElementById("diff-only") as HTMLInputElement;
  diffOnly.checked = true;
  diffOnly.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  assert.equal(document.getElementById("shown")!.textContent, "0 of 4 entries");
});
