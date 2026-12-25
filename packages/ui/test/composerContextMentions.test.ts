// Run with (from packages/ui): pnpm exec tsx --test test/composerContextMentions.test.ts
// Composer context references in the renderer (specs/composer-context-references.md,
// specs/mcp-resources.md): `@` panel items, resource mention markdown, bubble parsing and the `!`
// hint.
import assert from "node:assert/strict";
import test from "node:test";
import { buildContextMentionItems } from "../src/mentions/providers/contextMentionProvider.js";
import { buildMcpResourceMentionMarkdown, parseMentionMarkdown } from "../src/mentions/mentionMarkdown.js";
import { getMentionPanelGroupOrder } from "../src/mentions/mentionPanelRouting.js";
import {
  isPrivateShellCommandMessage,
  isShellCommandMessage,
  isShellOnlyCommandMessage,
  shellCommandHintKind,
} from "../src/prompt-editor/ShellCommandHintPlugin.js";

const labels = {
  diffLabel: "Working tree diff",
  diffDescription: "diff",
  commitLabel: "Commit…",
  commitDescription: "commit",
  resourceDescription: (server: string) => `Resource from ${server}`,
};

test("the context section offers @diff, @git:HEAD and the task's MCP resources", () => {
  const items = buildContextMentionItems(
    [
      { serverName: "notes", uri: "notes://today", title: "Today's notes", description: "Written today" },
      { serverName: "files", uri: "file:///a b.md" },
    ],
    labels,
  );
  assert.deepEqual(
    items.map((item) => [item.label, item.markdown]),
    [
      ["diff", "@diff"],
      ["git:HEAD", "@git:HEAD"],
      ["notes:Today's notes", "[@notes:Today's notes](mcp-resource://notes/notes%3A%2F%2Ftoday)"],
      ["files:file:///a b.md", "[@files:file:///a b.md](mcp-resource://files/file%3A%2F%2F%2Fa%20b.md)"],
    ],
  );
  assert.equal(items[2]!.description, "Resource from notes · Written today");
  assert.ok(items.every((item) => item.category === "context"));
  assert.equal(getMentionPanelGroupOrder("@").at(-1), "context");
  const full = buildContextMentionItems([], {
    ...labels,
    branchDiffLabel: "Branch diff…",
    diagnosticsLabel: "Diagnostics",
    symbolsLabel: "Symbols…",
    ruleLabel: "Rule…",
  });
  assert.deepEqual(
    full.map((item) => item.markdown),
    ["@diff", "@git:HEAD", "@diff:main", "@diagnostics", "@symbols:", "@rule:"],
  );
});

test("resource markdown escapes brackets in the label", () => {
  assert.equal(buildMcpResourceMentionMarkdown("s", "a]b", "x://y"), "[@s:a\\]b](mcp-resource://s/x%3A%2F%2Fy)");
});

test("the message bubble shows @diff and resource links as context chips", () => {
  const parts = parseMentionMarkdown("See @diff and [@notes:Today](mcp-resource://notes/notes%3A%2F%2Ftoday) @reviewer");
  assert.deepEqual(
    parts.filter((part) => part.type !== "text"),
    [
      { type: "context", label: "diff" },
      { type: "context", label: "notes:Today" },
      { type: "subagent", label: "reviewer" },
    ],
  );
  assert.deepEqual(
    parseMentionMarkdown("Fix @diagnostics").filter((part) => part.type !== "text"),
    [{ type: "context", label: "diagnostics" }],
  );
  // `@git:HEAD` and `@https://…` stay plain text in the bubble.
  assert.ok(parseMentionMarkdown("@git:HEAD @https://example.com").every((part) => part.type === "text"));
});

test("the ! hint shows only for a message that starts with !<command>", () => {
  assert.equal(isShellCommandMessage("!ls -la"), true);
  assert.equal(isShellCommandMessage("  !git status"), true);
  assert.equal(isShellCommandMessage("! ls"), false);
  assert.equal(isShellCommandMessage("run !ls"), false);
  // Only the command on one line: no model turn follows (the hint says so).
  assert.equal(isShellOnlyCommandMessage("!ls -la"), true);
  assert.equal(isShellOnlyCommandMessage("  !git status  "), true);
  assert.equal(isShellOnlyCommandMessage("!ls\nwhat is the biggest file?"), false);
  assert.equal(isShellOnlyCommandMessage("! ls"), false);
  // `!!` (specs/composer-context-references.md, "Private shell messages").
  assert.equal(isShellOnlyCommandMessage("!!ls"), false);
  assert.equal(isPrivateShellCommandMessage("!!ls -la"), true);
  assert.equal(isPrivateShellCommandMessage("!!ls\nexplain"), false);
  assert.equal(shellCommandHintKind("!!ls -la"), "private");
  assert.equal(shellCommandHintKind("!!ls\nexplain"), "privateNotCommand");
  assert.equal(shellCommandHintKind("!ls"), "shellOnly");
  assert.equal(shellCommandHintKind("!ls\nexplain"), "shell");
  assert.equal(shellCommandHintKind("hello"), "none");
});
