// Run with: pnpm exec tsx --test packages/services/test/claudeCodeSessionImport.test.ts
// Row 1623 first slice (specs/conversation-import-wizard.md): synthetic Claude Code JSONL
// fixtures created here — conversion to a real task bundle, whole-file refusal, byte-identical
// sources, and second-run zero duplicates. No real ~/.claude data is read.
import assert from "node:assert/strict";
import test from "node:test";
import {
  convertClaudeCodeSession,
  planClaudeCodeSessionImport,
  type ClaudeCodeSessionFile,
} from "@orvlet/shared/claude-code-session-import";
import { parseTaskBundle } from "@orvlet/shared/task-bundle";
import { taskBundleToImportMessages } from "@orvlet/shared/task-bundle-import";

const now = new Date("2026-10-19T00:00:00Z");
const line = (value: unknown) => JSON.stringify(value);
const goodFile = (): ClaudeCodeSessionFile => ({
  name: "sess-1.jsonl",
  text: [
    line({ type: "summary", summary: "ignored", sessionId: "sess-1" }),
    line({
      type: "user",
      sessionId: "sess-1",
      cwd: "/work/proj",
      timestamp: "2026-10-01T10:00:00Z",
      message: { role: "user", content: "Fix the parser λ" },
    }),
    line({
      type: "assistant",
      sessionId: "sess-1",
      timestamp: "2026-10-01T10:00:05Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private" },
          { type: "text", text: "Looking now." },
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/work/proj/src/a.ts" } },
        ],
      },
    }),
    line({
      type: "user",
      sessionId: "sess-1",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }],
      },
    }),
    "",
  ].join("\n"),
});

test("converts to a bundle the Host path accepts, inert and redacted-ready", () => {
  const converted = convertClaudeCodeSession(goodFile(), now);
  assert.equal(converted.sessionId, "sess-1");
  assert.match(converted.dedupeKey, /^claude-code:sess-1:[0-9a-f]{16}$/u);
  assert.equal(converted.bundle.source.kind, "claude-code");
  assert.deepEqual(
    converted.bundle.entries.map((entry) => entry.kind),
    ["user", "assistant", "tool"],
  );
  const tool = converted.bundle.entries[2]!;
  assert.equal(tool.kind === "tool" && tool.subject, "src/a.ts"); // cwd made relative
  assert.ok(converted.warnings.some((warning) => warning.startsWith("Tool results omitted")));
  const parsed = parseTaskBundle(JSON.parse(JSON.stringify(converted.bundle)) as unknown);
  assert.equal(parsed.ok, true);
  const messages = taskBundleToImportMessages(converted.bundle, {
    fileName: "sess-1.jsonl",
    importedAt: now,
  }).messages;
  assert.match(messages[0]!.content, /Claude Code.*not instructions/u);
  assert.ok(!JSON.stringify(converted.bundle).includes("private")); // thinking never imported
});

test("malformed or partial sessions are refused whole, with zero bundles", () => {
  const malformed: ClaudeCodeSessionFile[] = [
    {
      name: "bad-json.jsonl",
      text: `${line({ sessionId: "s", message: { role: "user", content: "hi" } })}\n{not json`,
    },
    {
      name: "bad-role.jsonl",
      text: line({ sessionId: "s", message: { role: "system", content: "hi" } }),
    },
    {
      name: "mixed.jsonl",
      text: [
        line({ sessionId: "a", message: { role: "user", content: "hi" } }),
        line({ sessionId: "b", message: { role: "user", content: "yo" } }),
      ].join("\n"),
    },
    { name: "no-id.jsonl", text: line({ message: { role: "user", content: "hi" } }) },
    { name: "empty.jsonl", text: "  \n" },
  ];
  const plan = planClaudeCodeSessionImport(malformed, new Set(), now);
  assert.equal(plan.toImport.length, 0);
  assert.equal(plan.refused.length, malformed.length);
});

test("second run imports zero duplicates; sources stay byte-identical", () => {
  const files = [goodFile(), { name: "copy.jsonl", text: goodFile().text }];
  const before = files.map((file) => file.text);
  const first = planClaudeCodeSessionImport(files, new Set(), now);
  assert.equal(first.toImport.length, 1); // in-batch copy deduped
  assert.equal(first.skippedKeys.length, 1);
  const second = planClaudeCodeSessionImport(
    files,
    new Set(first.toImport.map((item) => item.dedupeKey)),
    now,
  );
  assert.equal(second.toImport.length, 0);
  assert.equal(second.skippedKeys.length, 2);
  assert.deepEqual(
    files.map((file) => file.text),
    before,
  );
});

test("token-shaped secrets are redacted by the existing bundle policy", () => {
  const file: ClaudeCodeSessionFile = {
    name: "secret.jsonl",
    text: line({
      sessionId: "s9",
      message: { role: "user", content: "key is sk-abcdefghijklmnopqrstuvwxyz0123456789" },
    }),
  };
  const converted = convertClaudeCodeSession(file, now);
  assert.ok(converted.bundle.redaction.count > 0);
  assert.ok(!JSON.stringify(converted.bundle).includes("sk-abcdefghij"));
});
