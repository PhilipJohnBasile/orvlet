// Run with: pnpm exec tsx --test packages/services/test/taskBundle.test.ts
// Task bundles (specs/task-bundles.md): schema, redaction, conversion to import messages, the
// legacy conversation export, and the read-only Claude Code and Codex converters on fixtures.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { setDataBaseDir } from "../src/paths.js";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  TASK_BUNDLE_MAX_ENTRIES,
  buildTaskBundle,
  parseTaskBundle,
  redactWithCount,
  serializeTaskBundle,
  type TaskBundle,
} from "@orvlet/shared/task-bundle";
import {
  summarizeTaskBundle,
  taskBundleFileName,
  taskBundleToImportMessages,
} from "@orvlet/shared/task-bundle-import";
import {
  convertClaudeCodeSession,
  convertCodexSession,
  readTaskImportFile,
} from "@orvlet/shared/task-bundle-converters";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "task-import");
const NOW = new Date("2026-09-26T12:00:00.000Z");

function sampleBundle(): TaskBundle {
  return buildTaskBundle({
    title: "Fix the login redirect",
    exportedAt: NOW,
    settings: { provider: "local", model: "qwen3", mode: "edit", thoughtLevel: "" },
    workspaceRoot: "/work/project",
    entries: [
      { kind: "user", text: "Fix the redirect. Token ghp_abcdefghijklmnopqrstuvwxyz0123", at: 1 },
      { kind: "assistant", text: "Looking at the router.", at: 2 },
      {
        kind: "tool",
        name: "Edit",
        subject: "/work/project/src/router.ts",
        status: "completed",
        at: 3,
        file: { path: "/work/project/src/router.ts", change: "edit", additions: 3, deletions: 1 },
      },
      { kind: "tool", name: "Bash", subject: "npm test", status: "failed", at: 4 },
      { kind: "assistant", text: "Done.", at: 5 },
    ],
  });
}

test("a built bundle is redacted, relative and valid", () => {
  const bundle = sampleBundle();
  assert.equal(bundle.format, "orvlet-task");
  assert.equal(bundle.version, 1);
  assert.equal(bundle.exportedAt, NOW.toISOString());
  assert.equal(bundle.redaction.applied, true);
  assert.equal(bundle.redaction.count, 1);
  assert.match((bundle.entries[0] as { text: string }).text, /\[REDACTED\]/u);
  assert.doesNotMatch(serializeTaskBundle(bundle), /ghp_/u);
  const edit = bundle.entries[2];
  assert.equal(edit?.kind, "tool");
  assert.equal(edit?.kind === "tool" ? edit.file?.path : undefined, "src/router.ts");
  assert.equal(edit?.kind === "tool" ? edit.subject : undefined, "src/router.ts");
  assert.deepEqual(bundle.fileChanges, [{ path: "src/router.ts", additions: 3, deletions: 1, toolCalls: 1 }]);
  // Empty settings are dropped, the others kept.
  assert.deepEqual(bundle.settings, { provider: "local", model: "qwen3", mode: "edit" });
  const parsed = parseTaskBundle(JSON.parse(serializeTaskBundle(bundle)));
  assert.ok(parsed.ok);
  const summary = summarizeTaskBundle(bundle);
  assert.deepEqual(
    { messages: summary.messages, toolCalls: summary.toolCalls, filesChanged: summary.filesChanged },
    { messages: 3, toolCalls: 2, filesChanged: 1 },
  );
});

test("the schema refuses unknown keys, newer versions and oversized bundles", () => {
  const bundle = sampleBundle();
  const withExtra = { ...bundle, approvals: [{ tool: "Bash" }] };
  const extra = parseTaskBundle(withExtra);
  assert.equal(extra.ok, false);
  const newer = parseTaskBundle({ ...bundle, version: 2 });
  assert.deepEqual(newer, { ok: false, error: "This task bundle was made by a newer Orvlet (version 2)." });
  const badEntry = parseTaskBundle({ ...bundle, entries: [{ kind: "user", text: 5 }] });
  assert.equal(badEntry.ok, false);
  assert.match(badEntry.ok ? "" : badEntry.error, /^entries\.0\.text: /u);
  const tooMany = parseTaskBundle({
    ...bundle,
    entries: Array.from({ length: TASK_BUNDLE_MAX_ENTRIES + 1 }, () => ({ kind: "user", text: "x" })),
  });
  assert.equal(tooMany.ok, false);
  assert.equal(parseTaskBundle("text").ok, false);
  assert.equal(parseTaskBundle({ format: "something-else" }).ok, false);
});

test("the legacy conversation export is read as a bundle", () => {
  const legacy = {
    format: "orvlet-conversation",
    version: 1,
    title: "Old export",
    exportedAt: NOW.toISOString(),
    redacted: true,
    entries: [
      { role: "user", text: "Hi", at: 1 },
      {
        role: "tool",
        at: 2,
        tool: { name: "Edit", status: "completed", summary: "a.ts", diff: { filePath: "a.ts", additions: 2, deletions: 0, patch: "@@" } },
      },
      { role: "assistant", text: "Hello", at: 3 },
    ],
  };
  const parsed = parseTaskBundle(legacy);
  assert.ok(parsed.ok);
  assert.equal(parsed.bundle.source.kind, "orvlet");
  assert.deepEqual(parsed.bundle.fileChanges, [{ path: "a.ts", additions: 2, deletions: 0, toolCalls: 1 }]);
});

test("import messages start with the notice and fold tool calls into assistant text", () => {
  const { title, messages } = taskBundleToImportMessages(sampleBundle(), {
    fileName: "fix.orvlet-task.json",
    importedAt: NOW,
  });
  assert.equal(title, "Imported: Fix the login redirect");
  assert.equal(messages[0]?.role, "user");
  assert.match(messages[0]?.content ?? "", /^Imported from Orvlet \(fix\.orvlet-task\.json\) on 2026-09-26\./u);
  assert.match(messages[0]?.content ?? "", /tool calls in them were not run in this task/u);
  assert.deepEqual(
    messages.map((message) => message.role),
    ["user", "user", "assistant"],
  );
  const assistant = messages[2]?.content ?? "";
  assert.match(assistant, /Looking at the router\./u);
  assert.match(assistant, /\[Imported tool call, not run\] Edit src\/router\.ts \(completed\)/u);
  assert.match(assistant, /\[Imported tool call, not run\] Bash npm test \(failed\)/u);
  assert.match(assistant, /Done\.$/u);
});

test("redaction counts replaced values", () => {
  assert.deepEqual(redactWithCount("no secrets here"), { text: "no secrets here", count: 0 });
  const result = redactWithCount("key sk-proj-abcdefghijklmnopqrstu and AKIAABCDEFGHIJKLMNOP");
  assert.equal(result.count, 2);
  assert.equal(taskBundleFileName("Fix: the login!", NOW), "Fix-the-login-2026-09-26.orvlet-task.json");
});

test("Claude Code sessions convert with tool calls, failures and file entries", async () => {
  const text = await readFile(join(fixtures, "claude-code-session.jsonl"), "utf8");
  const result = convertClaudeCodeSession(text, NOW);
  assert.ok(result.ok);
  const { bundle, warnings } = result;
  assert.equal(bundle.title, "Fix the login redirect");
  assert.equal(bundle.source.kind, "claude-code");
  assert.deepEqual(warnings, ["1 line was skipped (not a record Orvlet reads)."]);
  const serialized = JSON.stringify(bundle);
  assert.doesNotMatch(serialized, /sk-ant-/u);
  assert.doesNotMatch(serialized, /secret reasoning|must not be imported|meta note|sidechain text|command-name/u);
  const kinds = bundle.entries.map((entry) => (entry.kind === "tool" ? `${entry.name}:${entry.status}` : entry.kind));
  assert.deepEqual(kinds, ["user", "assistant", "Read:completed", "Edit:completed", "Bash:failed", "assistant"]);
  assert.deepEqual(bundle.fileChanges, [{ path: "src/router.ts", additions: 0, deletions: 0, toolCalls: 1 }]);
  assert.equal(bundle.redaction.count, 1);
});

test("Codex sessions convert, leaving out injected context and developer messages", async () => {
  const text = await readFile(join(fixtures, "codex-rollout.jsonl"), "utf8");
  const result = convertCodexSession(text, NOW);
  assert.ok(result.ok);
  const { bundle } = result;
  assert.equal(bundle.source.kind, "codex");
  assert.equal(bundle.title, "Add a health check endpoint.");
  const serialized = JSON.stringify(bundle);
  assert.doesNotMatch(serialized, /environment_context|developer instructions|thinking/u);
  const kinds = bundle.entries.map((entry) => (entry.kind === "tool" ? `${entry.name}:${entry.status}:${entry.subject}` : entry.kind));
  assert.deepEqual(kinds, [
    "user",
    "shell:failed:rg health",
    "apply_patch:completed:src/health.ts",
    "apply_patch:completed:src/server.ts",
    "assistant",
  ]);
  assert.deepEqual(
    bundle.fileChanges.map((change) => change.path),
    ["src/health.ts", "src/server.ts"],
  );
});

test("format detection routes each file and refuses unknown or empty ones", async () => {
  const claude = await readFile(join(fixtures, "claude-code-session.jsonl"), "utf8");
  const codex = await readFile(join(fixtures, "codex-rollout.jsonl"), "utf8");
  const claudeResult = readTaskImportFile(claude, NOW);
  const codexResult = readTaskImportFile(codex, NOW);
  const bundleResult = readTaskImportFile(serializeTaskBundle(sampleBundle()), NOW);
  assert.equal(claudeResult.ok && claudeResult.format, "claude-code");
  assert.equal(codexResult.ok && codexResult.format, "codex");
  assert.equal(bundleResult.ok && bundleResult.format, "orvlet-task");
  assert.equal(readTaskImportFile("", NOW).ok, false);
  const unknown = readTaskImportFile('{"hello":"world"}', NOW);
  assert.equal(unknown.ok, false);
  const noMessages = readTaskImportFile('{"type":"user","sessionId":"s","message":{"content":[]}}', NOW);
  assert.deepEqual(noMessages, { ok: false, error: "No messages found in this file." });
});


test("signed export observes only an existing workspace owner and never starts a model", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-receipt-readonly-"));
  setDataBaseDir(directory);
  let starts = 0;
  const service = createOrvletAgentService({ commandResolver: async () => {
    starts++; throw new Error("Receipt export must not start a runtime");
  } });
  try {
    await assert.rejects(service.signTaskBundleReceipt({ workspacePath: directory, workspaceIdentity: "remote:test",
      remoteSessionId: "remote-session", sessionId: "missing-task", transcriptDiffHash: "a".repeat(64) }),
      (error: unknown) => (error as { code?: string }).code === "ORVLET_AGENT_RUNTIME_UNAVAILABLE");
    assert.equal(starts, 0);
  } finally { await service.disposeAllAndWait(); setDataBaseDir(null); await rm(directory, { recursive: true, force: true }); }
});
