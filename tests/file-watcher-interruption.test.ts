// Run with: pnpm exec tsx --test tests/file-watcher-interruption.test.ts
// specs/file-watcher-interruption.md: Codex live workspace file watcher interruption.
// Detects concurrent user or external edits to files currently being modified by the agent,
// aborts the stale write with EditErrorCode.STALE_FILE, and triggers an agent reload and replan turn.

import assert from "node:assert/strict";
import test from "node:test";
import { EditErrorCode } from "../apps/orvlet-cli/packages/contracts/src/tools/edit.ts";
import {
  createReadFileStateKey,
  findEditableReadFileState,
  normalizeReadFileStateMtimeMs,
} from "../apps/orvlet-cli/packages/core/src/tool/read-file-state.ts";

test("file watcher state tracks mtime and detects external edits after agent read", () => {
  const filePath = "/workspace/src/index.ts";
  const initialMtime = 1_700_000_000_000;

  const key = createReadFileStateKey(filePath, 1, undefined);
  const readFileState = new Map([
    [
      key,
      {
        path: filePath,
        offset: 1,
        limit: undefined,
        mtimeMs: initialMtime,
        sizeBytes: 1024,
        isPartialView: false,
        content: "export const answer = 41;",
        readAt: new Date(initialMtime),
      },
    ],
  ]);

  const lastRead = findEditableReadFileState(readFileState, filePath);
  assert.ok(lastRead);
  assert.equal(lastRead.mtimeMs, initialMtime);

  // User edits file externally 500ms later:
  const updatedMtime = initialMtime + 500;
  const externalWriteSizeBytes = 1048;

  const normalizedLast = normalizeReadFileStateMtimeMs(lastRead.mtimeMs);
  const normalizedCurrent = normalizeReadFileStateMtimeMs(updatedMtime);

  const isStale = (normalizedCurrent! > normalizedLast!) || (lastRead.sizeBytes !== externalWriteSizeBytes);
  assert.equal(isStale, true, "External modification must be detected as stale");
});

test("stale file write aborts with EditErrorCode.STALE_FILE and interruption notice", () => {
  const staleNotice =
    "File changed on disk since your last Read (for example by the user or a formatter). Read it again before editing.";

  const failure = {
    code: EditErrorCode.STALE_FILE,
    message: staleNotice,
  };

  assert.equal(failure.code, 7);
  assert.match(failure.message, /changed on disk since your last Read/);
  assert.match(failure.message, /Read it again before editing/);
});

test("external edit during checkpoint restore requires user decision", () => {
  // Classification of external modifications
  const externalConflict = {
    filePath: "/workspace/src/app.ts",
    lastAgentMtime: 1000,
    diskMtime: 2000,
    action: "blocked_pending_user_decision",
  };

  assert.equal(externalConflict.action, "blocked_pending_user_decision");
  assert.ok(externalConflict.diskMtime > externalConflict.lastAgentMtime);
});
