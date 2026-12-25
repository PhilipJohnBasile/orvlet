// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskPortability.test.ts
// Renderer helpers of task bundles (specs/task-bundles.md) and the every-turn chip
// (specs/personalization.md): rows → a redacted bundle with settings and file changes, reading a
// chosen file in ranges, and the chip's text.
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { parseTaskBundle } from "@orvlet/shared/task-bundle";
import { buildTaskBundleFromRows } from "../src/lib/taskBundleExport.js";
import { readLocalFileText } from "../src/lib/readLocalFileText.js";
import { conversationExportFileName } from "../src/lib/conversationExport.js";
import { describeAlwaysInstructionsChip } from "../src/components/AlwaysInstructionsChip.js";

const rows = [
  { kind: "userInput", rowId: 1, createdAt: 10, origin: "realUser", text: "Fix it. token ghp_abcdefghijklmnopqrstuvwxyz0123" },
  { kind: "assistantText", rowId: 2, createdAt: 11, text: "Done." },
  {
    kind: "toolCall",
    rowId: 3,
    createdAt: 12,
    toolName: "Edit",
    status: "success",
    input: { file_path: "/work/app/src/a.ts" },
    output: { display: { kind: "file_diff", filePath: "/work/app/src/a.ts", additions: 2, deletions: 1, structuredPatch: [] } },
  },
  { kind: "userInput", rowId: 4, createdAt: 13, origin: "systemNotice", text: "not a user message" },
] as unknown as ConversationRow[];

test("rows become a redacted bundle with settings and relative file changes", () => {
  const { bundle, text } = buildTaskBundleFromRows(rows, {
    title: "Fix",
    exportedAt: new Date("2026-09-26T00:00:00.000Z"),
    settings: { provider: "local", model: "m", mode: "edit" },
    workspaceRoot: "/work/app",
  });
  assert.ok(parseTaskBundle(JSON.parse(text)).ok);
  assert.equal(bundle.entries.length, 3);
  assert.equal(bundle.redaction.count, 1);
  assert.doesNotMatch(text, /ghp_/u);
  assert.deepEqual(bundle.fileChanges, [{ path: "src/a.ts", additions: 2, deletions: 1, toolCalls: 1 }]);
  // Row states are mapped to the bundle's words ("success" → "completed").
  assert.equal(bundle.entries[2]?.kind === "tool" ? bundle.entries[2].status : undefined, "completed");
  assert.deepEqual(bundle.settings, { provider: "local", model: "m", mode: "edit" });
  assert.equal(conversationExportFileName("Fix it", "bundle", new Date("2026-09-26T00:00:00.000Z")), "Fix-it-2026-09-26.orvlet-task.json");
});

test("a chosen file is read in ranges and decoded once; large files are refused", async () => {
  const bytes = new TextEncoder().encode(`${"é".repeat(700_000)}end`);
  const reads: number[] = [];
  const files = {
    stat: async () => ({ size: bytes.byteLength, type: "file" }),
    readFileRange: async ({ offset, length }: { offset: number; length: number }) => {
      reads.push(offset);
      return bytes.slice(offset, offset + length);
    },
  };
  const text = await readLocalFileText(files, "/x.jsonl", 20 * 1024 * 1024);
  assert.ok(reads.length > 1);
  assert.equal(text.length, 700_003);
  assert.ok(text.endsWith("end"));
  await assert.rejects(readLocalFileText(files, "/x.jsonl", 10), /larger than/u);
});

test("the every-turn chip names its sources and says when the project's are skipped", () => {
  const file = { path: "/p", exists: true, text: "x", sha256: "h" };
  assert.equal(describeAlwaysInstructionsChip(null), null);
  assert.equal(describeAlwaysInstructionsChip({ user: { ...file, applied: false } }), null);
  assert.deepEqual(describeAlwaysInstructionsChip({ user: { ...file, applied: true } }), {
    label: "Every turn",
    tooltip: "Sent with every turn: Your instructions. Open settings.",
    warning: false,
  });
  const skipped = describeAlwaysInstructionsChip({
    user: { ...file, applied: true },
    project: { ...file, applied: false, skippedReason: "This folder is not trusted." },
  });
  assert.equal(skipped?.label, "Every turn: project skipped");
  assert.equal(skipped?.warning, true);
  assert.match(skipped?.tooltip ?? "", /not used: This folder is not trusted\./u);
});
