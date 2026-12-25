import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { aggregateTaskContextChanges, collectTaskContextChangeTurns, collectTaskContextSources, summarizeTaskContextWorkers, taskContextScopeKey } from "../src/task-context/taskContextModel.js";

test("task context preserves remote endpoint, workspace identity and task scope", () => {
  const scope = { workspacePath: "/project", sessionId: "same" };
  assert.notEqual(taskContextScopeKey(scope), taskContextScopeKey({ ...scope, workspaceIdentity: "ssh:a" }));
  assert.notEqual(taskContextScopeKey({ ...scope, workspaceIdentity: "ssh:a", remoteSessionId: "one" }), taskContextScopeKey({ ...scope, workspaceIdentity: "ssh:a", remoteSessionId: "two" }));
  assert.equal(taskContextScopeKey(scope), taskContextScopeKey({ ...scope, workspaceIdentity: "  " }));
});

test("sources are canonical user attachments, deduplicated newest first with original row targets", () => {
  const rows = [
    { kind: "userInput", rowId: 1, entityId: "old", attachments: [{ ref: "shared", fileName: "old.png", mime: "image/png", bytes: 10 }] },
    { kind: "assistantText", rowId: 2, text: "result.png" },
    { kind: "userInput", rowId: 3, entityId: "new", attachments: [{ ref: "shared", fileName: "new.png", mime: "image/png", bytes: 10 }, { ref: "document", fileName: "notes.pdf", mime: "application/pdf", bytes: 20 }] },
  ] as ConversationRow[];
  const sources = collectTaskContextSources(rows);
  assert.deepEqual(sources.map((item) => item.fileName), ["new.png", "notes.pdf"]);
  assert.equal(sources[1]?.attachmentIndex, 1);
  assert.deepEqual(sources[0]?.target, { rowId: 3, entityId: "new" });
});

test("change turns come from projection headers, skip reverted/empty turns, and aggregate by path", () => {
  const rows = [
    { kind: "turnHeader", rowId: 1, entityId: "t1", fileChanges: { additions: 2, deletions: 0, files: 1 } },
    { kind: "turnHeader", rowId: 2, entityId: "t2", fileChanges: { additions: 5, deletions: 5, files: 1, state: "reverted" } },
    { kind: "turnHeader", rowId: 3, entityId: "t3", fileChanges: { additions: 0, deletions: 0, files: 0 } },
    { kind: "turnHeader", rowId: 4, entityId: "t4", fileChanges: { additions: 3, deletions: 1, files: 2 } },
    { kind: "userInput", rowId: 5, text: "hi" },
  ] as ConversationRow[];
  const turns = collectTaskContextChangeTurns(rows);
  assert.deepEqual(turns.map((turn) => turn.target.entityId), ["t1", "t4"]);
  const totals = aggregateTaskContextChanges(turns, new Map([
    ["1:t1", [{ path: "src/tracked.txt", additions: 2, deletions: 0 }]],
    ["4:t4", [
      { path: "src/tracked.txt", additions: 1, deletions: 1 },
      { path: "README.md", additions: 2, deletions: 0 },
    ]],
  ]));
  assert.deepEqual(totals, {
    fileCount: 2,
    added: 5,
    removed: 1,
    files: [
      { path: "README.md", added: 2, removed: 0 },
      { path: "src/tracked.txt", added: 3, removed: 1 },
    ],
  });
  // Without per-file items the header totals still aggregate (files counted per turn).
  const headerOnly = aggregateTaskContextChanges(turns, new Map());
  assert.deepEqual(headerOnly, { fileCount: 3, added: 5, removed: 1, files: [] });
});

test("worker summary never presents failed, cancelled or unpaged workers as successful", () => {
  assert.deepEqual(summarizeTaskContextWorkers([{ status: "running" }, { status: "waiting" }], [{ status: "success" }, { status: "failed" }, { status: "cancelled" }, { status: "lost" }], 4), {
    working: 1, waiting: 1, done: 1, failed: 1, cancelled: 1, lost: 1, ended: 4, hasMore: false,
  });
  assert.equal(summarizeTaskContextWorkers([], [{ status: "success" }], 8).hasMore, true);
  assert.equal(summarizeTaskContextWorkers([], [{ status: "success" }], 8).done, 1);
});
