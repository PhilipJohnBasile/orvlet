// Run: pnpm exec tsx --test packages/shared/test/activityLedger.row2784.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalLedgerExport, deriveActivityEntries, ledgerUrl, matchesLedgerQuery } from "../src/activityLedger.ts";

const done = (tool: string, input: Record<string, unknown>, callId = tool) => ({ type: "tool", tool, callId, state: { status: "completed", input } });

test("a turn's tool calls become file, page, app, message and command entries; failed calls and bodies are not kept", () => {
  const entries = deriveActivityEntries({
    taskId: "t1",
    workspaceKey: "/w",
    at: 100,
    parts: [
      done("Edit", { file_path: "src/a.ts" }),
      done("WebFetch", { url: "https://user:pw@example.com/docs?token=abc#x" }),
      done("mcp__node_repl__js", { code: 'await tab.goto("https://example.org/a"); await tab.goto("https://example.org/a")' }),
      done("mcp__computer-use__app_click", { app: "Notes" }),
      done("mcp__apple-data__mail_create_draft", { to: "alex@example.com", subject: "Invoice", body: "SECRET BODY sk-proj-abcdefghijklmnopqrstuvwxyz" }),
      done("Bash", { command: "pnpm test" }),
      { type: "tool", tool: "Write", callId: "bad", state: { status: "error", input: { file_path: "x" } } },
      { type: "text", text: "hello" },
    ],
  });
  assert.deepEqual(entries.map((entry) => entry.kind), ["file", "page", "page", "app", "message", "command"]);
  assert.equal(entries[0]!.undo.kind, "checkpoint");
  assert.equal(entries[1]!.subject, "example.com/docs", "credentials, query and fragment are dropped");
  assert.equal(entries[2]!.subject, "example.org/a");
  assert.equal(entries[3]!.summary, "Controlled Notes");
  assert.equal(entries[4]!.summary, "Drafted alex@example.com — Invoice");
  assert.ok(entries.every((entry) => !JSON.stringify(entry).includes("SECRET BODY")), "message bodies are never kept");
  assert.equal(new Set(entries.map((entry) => entry.id)).size, entries.length);
});

test("patches list every file; ledgerUrl refuses non-web schemes", () => {
  const entries = deriveActivityEntries({ taskId: "t", workspaceKey: "/w", at: 1, parts: [done("ApplyPatch", { patch_text: "*** Add File: a.ts\n+x\n*** Update File: b.ts\n" })] });
  assert.deepEqual(entries.map((entry) => entry.subject), ["a.ts", "b.ts"]);
  assert.equal(ledgerUrl("file:///etc/passwd"), null);
  assert.equal(ledgerUrl("not a url"), null);
});

test("search matches every word across summary, subject, tool and kind; filters narrow by kind, task and time", () => {
  const entries = deriveActivityEntries({ taskId: "t1", workspaceKey: "/w", at: 50, parts: [done("Edit", { file_path: "src/upload.ts" }), done("Bash", { command: "pnpm test" })] });
  const [file, command] = entries;
  assert.equal(matchesLedgerQuery(file!, { text: "edited upload" }), true);
  assert.equal(matchesLedgerQuery(file!, { text: "upload pnpm" }), false);
  assert.equal(matchesLedgerQuery(command!, { kind: "command" }), true);
  assert.equal(matchesLedgerQuery(file!, { kind: "command" }), false);
  assert.equal(matchesLedgerQuery(file!, { taskId: "other" }), false);
  assert.equal(matchesLedgerQuery(file!, { since: 51 }), false);
});

test("the export text is stable and changes when an entry changes", () => {
  const entries = deriveActivityEntries({ taskId: "t", workspaceKey: "/w", at: 1, parts: [done("Edit", { file_path: "a.ts" })] });
  const text = canonicalLedgerExport(entries, 99);
  assert.equal(text, canonicalLedgerExport(entries, 99));
  assert.match(text, /^orvlet-activity-ledger v1\n99\n1\n/u);
  assert.notEqual(text, canonicalLedgerExport([{ ...entries[0]!, subject: "b.ts" }], 99));
});
