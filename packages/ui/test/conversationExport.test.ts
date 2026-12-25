// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
// specs/conversation-export.md: what is exported, redaction, Markdown and JSON shape.
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildConversationExport,
  collectConversationExportEntries,
  conversationExportFileName,
  countExportRedactions,
  redactExportText,
} from "../src/lib/conversationExport.js";

const base = (rowId: number) => ({ rowId, turnId: "t1", createdAt: 1_000 + rowId, createdAtSeq: rowId });
const rows = [
  { ...base(1), kind: "turnHeader", origin: "userInput", state: "completedSuccess", startedAt: 1 },
  { ...base(2), kind: "userInput", origin: "realUser", text: "Deploy with key sk-proj-ABCDEFGHIJKLMNOPQRSTUV please" },
  { ...base(3), kind: "reasoning", text: "private thinking", state: "complete" },
  {
    ...base(4),
    kind: "toolCall",
    toolCallId: "c1",
    toolName: "Bash",
    status: "success",
    inputText: "",
    input: { command: "curl -H 'Authorization: Bearer abc.def' https://example.com/x?token=1" },
    output: { text: "HUGE OUTPUT" },
  },
  {
    ...base(5),
    kind: "toolCall",
    toolCallId: "c2",
    toolName: "Edit",
    status: "success",
    inputText: "",
    input: { file_path: "/Users/sam/project/app.ts" },
    output: {
      text: "",
      display: {
        kind: "file_diff",
        filePath: "/Users/sam/project/app.ts",
        additions: 1,
        deletions: 1,
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+```b"] }],
      },
    },
  },
  { ...base(6), kind: "assistantText", text: "Done. password=hunter2", state: "complete" },
  { ...base(7), kind: "userInput", origin: "synthetic", text: "system note" },
] as unknown as ConversationRow[];

test("entries keep messages and one-line tool summaries, never reasoning or tool output", () => {
  const entries = collectConversationExportEntries(rows);
  assert.deepEqual(
    entries.map((entry) => entry.role),
    ["user", "tool", "tool", "assistant"],
  );
  const text = JSON.stringify(entries);
  assert.doesNotMatch(text, /private thinking|HUGE OUTPUT|system note/);
  assert.doesNotMatch(text, /sk-proj-ABCDEFGHIJKLMNOPQRSTUV|hunter2|abc\.def|token=1|\/Users\/sam/);
  assert.match(text, /\[REDACTED\]/);
  assert.equal(entries.some((entry) => entry.role === "tool" && entry.tool.diff), false);
});

test("Markdown export fences diffs safely when asked", () => {
  const markdown = buildConversationExport(rows, {
    format: "markdown",
    includeDiffs: true,
    title: "Release /Users/sam/notes",
    exportedAt: new Date("2026-09-25T10:00:00Z"),
  });
  assert.match(markdown, /^# Release \[USER_PATH\]/);
  assert.match(markdown, /## User/);
  assert.match(markdown, /> \*\*Tool\*\* Bash `curl/);
  assert.match(markdown, /````diff\n@@ -1,1 \+1,1 @@\n-a\n\+```b\n````/);
  assert.doesNotMatch(markdown, /hunter2|sk-proj/);
});

test("JSON export is a versioned, redacted document", () => {
  const json = JSON.parse(
    buildConversationExport(rows, { format: "json", title: "T", exportedAt: new Date(0) }),
  ) as { format: string; version: number; redacted: boolean; entries: unknown[] };
  assert.equal(json.format, "orvlet-conversation");
  assert.equal(json.version, 1);
  assert.equal(json.redacted, true);
  assert.equal(json.entries.length, 4);
});

test("token shapes and file names", () => {
  assert.equal(redactExportText("ghp_abcdefghijklmnopqrstuvwxyz0123"), "[REDACTED]");
  assert.equal(redactExportText("AKIAABCDEFGHIJKLMNOP"), "[REDACTED]");
  assert.equal(
    conversationExportFileName("Fix: the *login* bug!", "markdown", new Date("2026-09-25T00:00:00Z")),
    "Fix-the-login-bug-2026-09-25.md",
  );
  assert.equal(conversationExportFileName("???", "json", new Date("2026-09-25T00:00:00Z")), "conversation-2026-09-25.json");
});

test("redaction preserves Markdown link delimiters and harmless JSON formatting", () => {
  assert.equal(
    redactExportText("[Docs](https://example.test/docs?q=hello#intro)."),
    "[Docs](https://example.test/docs).",
  );
  assert.equal(
    redactExportText("[Account](https://example.test/account?token=synthetic-secret)."),
    "[Account](https://example.test/[REDACTED]).",
  );
  assert.equal(redactExportText("An array: [1, 2, 3]."), "An array: [1, 2, 3].");
  const example = '```json\n{ "ok": true, "nested": [1, 2, 3] }\n```';
  assert.equal(redactExportText(example), example);
  assert.equal(redactExportText('{\n  "ok": true\n}'), '{\n  "ok": true\n}');
  assert.doesNotMatch(
    redactExportText('```json\n{ "password": "synthetic-secret", "ok": true }\n```'),
    /synthetic-secret/,
  );
  assert.equal(
    redactExportText('{"example":"password=synthetic-secret","example":"safe"}'),
    '{"example":"safe"}',
  );
});

test("HTML export is one self-contained, escaped, redacted page that loads nothing", () => {
  const withMarkup = [
    ...rows,
    { ...base(8), kind: "assistantText", text: "<script>alert(1)</script><img src=https://evil.example/x>", state: "complete" },
  ] as unknown as ConversationRow[];
  const html = buildConversationExport(withMarkup, {
    format: "html",
    includeDiffs: true,
    title: "Deploy <prod>",
    exportedAt: new Date("2026-09-25T00:00:00Z"),
  });
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'/);
  assert.match(html, /<title>Deploy &lt;prod&gt;<\/title>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script|<img|<link|<iframe|<a /i);
  assert.doesNotMatch(html, /sk-proj-ABCDEFGHIJKLMNOPQRSTUV|hunter2|abc\.def|\/Users\/sam/);
  assert.match(html, /not uploaded anywhere/);
  assert.equal(countExportRedactions(html), (html.match(/\[REDACTED\]/g) ?? []).length);
  assert.ok(countExportRedactions(html) >= 3);
  assert.equal(conversationExportFileName("Deploy", "html", new Date("2026-09-25T00:00:00Z")), "Deploy-2026-09-25.html");
});

// Row 1825 (specs/conversation-export.md, "Read-only snapshot"): a static copy that says it does not update.
test("a read-only snapshot is a static page that says so, with secrets redacted and no way to update", () => {
  const takenAt = new Date("2026-10-24T10:00:00Z");
  const html = buildConversationExport(rows, { format: "snapshot", title: "Release", exportedAt: takenAt });
  assert.match(html, /<meta name="orvlet-snapshot" content="read-only; taken 2026-10-24T10:00:00\.000Z">/u);
  assert.match(html, /<strong>Read-only snapshot\.<\/strong> Read-only snapshot taken 2026-10-24T10:00:00\.000Z\. It is a static copy: it does not update when the task continues/u);
  assert.doesNotMatch(html, /<script|src=|href=|sk-proj-ABCDEFGHIJKLMNOPQRSTUV|hunter2|abc\.def/u, "no script or remote resource, no secret");
  assert.match(html, /default-src 'none'/u);
  assert.ok(countExportRedactions(html) >= 2);
  // A later turn of the task does not reach the file: it is built from the rows at that moment.
  const later = [...rows, { ...base(8), kind: "assistantText", text: "A reply after the snapshot", state: "complete" }] as unknown as ConversationRow[];
  assert.doesNotMatch(html, /A reply after the snapshot/u);
  assert.match(buildConversationExport(later, { format: "snapshot", title: "Release", exportedAt: takenAt }), /A reply after the snapshot/u);
  // The same notice rides on the other formats when the flag is set (publishing uses it).
  const markdown = buildConversationExport(rows, { format: "markdown", title: "Release", exportedAt: takenAt, snapshot: true });
  assert.match(markdown, /> Read-only snapshot taken 2026-10-24T10:00:00\.000Z\./u);
  const json = JSON.parse(buildConversationExport(rows, { format: "json", title: "Release", exportedAt: takenAt, snapshot: true })) as { snapshot?: { readOnly: boolean; takenAt: string } };
  assert.deepEqual([json.snapshot?.readOnly, json.snapshot?.takenAt], [true, "2026-10-24T10:00:00.000Z"]);
  // An ordinary export carries no snapshot claim.
  assert.doesNotMatch(buildConversationExport(rows, { format: "html", title: "Release", exportedAt: takenAt }), /orvlet-snapshot|Read-only snapshot/u);
  assert.equal(conversationExportFileName("Release notes", "snapshot", takenAt), "Release-notes-2026-10-24-snapshot.html");
});

test("markdown includes the raw log path only when known", () => {
  const opts = { format: "markdown" as const, title: "T", exportedAt: new Date(0) };
  const without = buildConversationExport(rows as never, opts);
  assert.ok(!without.includes("Raw log:"));
  const withPath = buildConversationExport(rows as never, { ...opts, rawLogPath: "/var/log/orvlet/s1.jsonl" });
  assert.ok(withPath.includes("Raw log: `/var/log/orvlet/s1.jsonl`"));
});
