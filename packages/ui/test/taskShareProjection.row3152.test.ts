// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskShareProjection.row3152.test.ts
// specs/task-share-read-only-link-row3152.md: the projection a reader receives. Secrets, home paths,
// reasoning, tool output, private `!!` turns, approvals and questions never cross; attachment ids
// are opaque and stop resolving when the row changes.
import assert from "node:assert/strict";
import test from "node:test";
import { TASK_SHARE_MAX_ATTACHMENT_BYTES, taskShareSnapshotSchema } from "@orvlet/shared";
import type { ConversationSnapshot, PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";
import {
  projectTaskShareSnapshot,
  resolveTaskShareAttachment,
  taskShareAttachments,
} from "../src/task-share/taskShareProjection.js";

const SECRET = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
const GITHUB = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

function approval(): PendingInteraction {
  return {
    interactionId: "interaction-secret-id",
    kind: "permission",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: "call-1",
      toolName: "Bash",
      summary: "Run a command",
      detail: { command: "rm -rf /tmp/x" },
      options: [
        { optionId: "allow", kind: "allowOnce", label: "allow" },
        { optionId: "deny", kind: "deny", label: "deny" },
      ],
    },
  } as PendingInteraction;
}

function snapshot(): ConversationSnapshot {
  const rows: unknown[] = [
    {
      kind: "userInput",
      rowId: 1,
      entityId: "message-1",
      turnId: "t",
      createdAt: 1,
      createdAtSeq: 1,
      text: `Use my key ${SECRET} in /Users/someone/project/.env`,
      origin: "realUser",
      attachments: [
        {
          ref: "orvlet-artifact://task-1/attachment-1",
          fileName: "/Users/someone/private/plan.txt",
          mime: "text/plain",
          bytes: 12,
        },
        {
          ref: "attachment:large",
          fileName: "huge.bin",
          mime: "application/octet-stream",
          bytes: TASK_SHARE_MAX_ATTACHMENT_BYTES + 1,
        },
      ],
    },
    {
      kind: "userInput",
      rowId: 2,
      turnId: "t-private",
      createdAt: 2,
      createdAtSeq: 2,
      text: "private shell command",
      origin: "realUser",
      privateShell: true,
      attachments: [
        { ref: "attachment:private", fileName: "private.txt", mime: "text/plain", bytes: 3 },
      ],
    },
    {
      kind: "reasoning",
      rowId: 3,
      turnId: "t",
      createdAt: 3,
      createdAtSeq: 3,
      text: "private thoughts",
      state: "complete",
    },
    {
      kind: "toolCall",
      rowId: 4,
      turnId: "t",
      createdAt: 4,
      createdAtSeq: 4,
      toolCallId: "c",
      toolName: "Read",
      status: "success",
      inputText: "",
      input: { file_path: "/Users/someone/project/secrets.txt" },
      output: { type: "text", text: "TOOL OUTPUT WITH PASSWORD=hunter2" },
    },
    {
      kind: "assistantText",
      rowId: 5,
      turnId: "t",
      createdAt: 5,
      createdAtSeq: 5,
      text: `Done. The token ${GITHUB} works.`,
      state: "complete",
    },
  ];
  return {
    sessionId: "task-1",
    pendingInteractions: [approval()],
    meta: { title: `Deploy with ${SECRET}` },
    control: { phase: "completedSuccess", canStop: false, activeWorks: [] },
    rows: { window: rows, totalCount: rows.length, firstRowId: 1 },
  } as unknown as ConversationSnapshot;
}

test("row 3152 projection: redaction, no pending or private shell, bounded attachments", () => {
  const source = snapshot();
  const view = projectTaskShareSnapshot(source, "Deploy", 42);
  assert.ok(taskShareSnapshotSchema.safeParse(view).success);
  const json = JSON.stringify(view);
  assert.equal(json.includes(SECRET), false, "API keys are redacted");
  assert.equal(json.includes(GITHUB), false, "GitHub tokens are redacted");
  assert.equal(json.includes("/Users/someone"), false, "home and file paths are redacted");
  assert.equal(json.includes("private thoughts"), false, "no reasoning");
  assert.equal(json.includes("hunter2"), false, "no tool output");
  assert.equal(json.includes("interaction-secret-id"), false, "no interaction id");
  assert.equal(json.includes("private shell command"), false, "no private shell turn");
  assert.equal(json.includes("private.txt"), false, "no private shell attachment");
  assert.equal(json.includes("orvlet-artifact://task-1/attachment-1"), false, "no local attachment reference");
  assert.equal(view.items.length, 3, "user, tool and assistant rows only");

  const attachments = view.attachments;
  assert.equal(attachments.length, 1, "one allowed attachment; the oversized one is omitted");
  assert.deepEqual(attachments[0], {
    id: "r1-0",
    fileName: "plan.txt",
    mime: "text/plain",
    bytes: 12,
  });

  const resolved = resolveTaskShareAttachment(source, "r1-0");
  assert.equal(resolved?.ref, "orvlet-artifact://task-1/attachment-1");
  assert.equal(resolved?.attachmentIndex, 0);
  assert.equal(
    resolveTaskShareAttachment(source, "r2-0"),
    null,
    "a private shell attachment never resolves",
  );
  assert.equal(resolveTaskShareAttachment(source, "r99-0"), null);
  assert.equal(resolveTaskShareAttachment(source, "not-an-id"), null);
});

test("row 3152 projection: an id stops resolving when its row changes", () => {
  const source = snapshot();
  const changed = {
    ...source,
    rows: {
      ...source.rows,
      window: source.rows.window.filter((row) => row.kind === "userInput" && row.rowId !== 1),
    },
  } as ConversationSnapshot;
  assert.equal(resolveTaskShareAttachment(changed, "r1-0"), null);
  assert.deepEqual(taskShareAttachments(changed), []);
});


test("row 3152: attachment authorization rejects paths, traversal, foreign tasks and oversized descriptors", () => {
  for (const ref of ["/tmp/shared-link", "/tmp/../private", "file:///etc/passwd",
    "https://example.invalid/private", "orvlet-artifact://other-task/attachment-1",
    "orvlet-artifact://task-1/%2e%2e", "orvlet-artifact://task-1/../secret"]) {
    const source = snapshot();
    const row = source.rows.window.find((item) => item.kind === "userInput")!;
    assert.equal(row.kind, "userInput");
    if (row.kind !== "userInput") throw new Error("Missing fixture row");
    row.attachments![0]!.ref = ref;
    assert.deepEqual(taskShareAttachments(source), [], ref);
    assert.equal(resolveTaskShareAttachment(source, "r1-0"), null, ref);
  }
  const source = snapshot();
  assert.equal(resolveTaskShareAttachment(source, "r1-1"), null, "oversized attachment never reads");
});


test("row 3152: a path attachment uses its stored preview copy without exposing the path", () => {
  const source = snapshot();
  const row = source.rows.window[0];
  if (row?.kind !== "userInput") throw new Error("Missing fixture row");
  row.attachments![0]!.previewRef = row.attachments![0]!.ref;
  row.attachments![0]!.ref = "/tmp/original-now-a-symlink";
  assert.equal(resolveTaskShareAttachment(source, "r1-0")?.ref, "orvlet-artifact://task-1/attachment-1");
  assert.equal(taskShareAttachments(source).length, 1);
  assert.equal(JSON.stringify(projectTaskShareSnapshot(source, "Title", 42)).includes("/tmp/original"), false);
});
