// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/checkpoint-tree.test.ts
// specs/checkpoints.md: timeline, restore modes, external-edit protection, compensation and redo.
// The runtime is a plain object with in-memory ports; nothing is spawned.
import assert from "node:assert/strict";
import test from "node:test";
import { FileSystemPortError, SessionEventType, type SessionEvent } from "@orvlet/contracts";
import {
  applyCheckpointRestore,
  checkpointConversationEffects,
  listCheckpointTree,
  previewCheckpointRestore,
  readCheckpointFileState,
} from "../src/runtime/methods/checkpoint-tree.ts";
import { fileStateAtBoundary } from "../src/runtime/helpers/checkpoint-file-state.ts";
import {
  classifyPlannedPath,
  conversationKeepForTurn,
  planPathTargets,
  recordsAfterBoundary,
  type FileHistoryRecord,
} from "../src/runtime/helpers/checkpoint-tree-plan.ts";

const ROOT = "/ws";

interface Fixture {
  runtime: Record<string, unknown>;
  files: Map<string, string>;
  events: SessionEvent[];
  session: { revert?: Record<string, unknown> };
  revertCalls: Array<Record<string, unknown>>;
  rebuilds: number;
  failWritesFor: Set<string>;
}

function message(id: string, role: "user" | "assistant", created: number, turnId: string, text = "") {
  return {
    info: {
      id,
      sessionID: "sess",
      role,
      time: { created },
      anchor: { turnId },
      ...(role === "assistant" ? { parentID: "x" } : {}),
    },
    parts: text ? [{ id: `${id}_p`, type: "text", text }] : [],
  };
}

function checkpointArtifact(path: string, before: string | null, after: string) {
  return JSON.stringify({
    version: 1,
    kind: "workspace_file_before_change",
    createdAt: new Date(0).toISOString(),
    toolCallId: `call_${path}`,
    toolName: "Write",
    files: [
      {
        path,
        existedBefore: before !== null,
        beforeContent: before,
        afterContent: after,
        structuredPatch: [],
      },
    ],
  });
}

function createFixture(): Fixture {
  const files = new Map<string, string>([
    [`${ROOT}/a.txt`, "a3"],
    [`${ROOT}/b.txt`, "b2"],
  ]);
  const artifacts = new Map<string, string>();
  const events: SessionEvent[] = [];
  let sequence = 0;
  const addCheckpoint = (
    id: string,
    time: number,
    turnId: string,
    messageId: string,
    path: string,
    before: string | null,
    after: string,
  ) => {
    const uri = `artifact://${id}`;
    artifacts.set(uri, checkpointArtifact(path, before, after));
    sequence += 1;
    events.push({
      id: `evt_${id}`,
      sessionId: "sess",
      type: SessionEventType.CheckpointCreated,
      timestamp: new Date(time),
      sequenceNumber: sequence,
      turnId,
      traceId: "trace",
      payload: {
        checkpointId: id,
        messageId,
        targetMessageId: messageId,
        toolMessageId: `${messageId}-tools`,
        scope: "workspace",
        snapshotRef: uri,
        fileCount: 1,
      },
    } as unknown as SessionEvent);
  };
  addCheckpoint("c1", 1100, "t1", "A1", "a.txt", null, "a1");
  addCheckpoint("c2", 2100, "t2", "A2", "a.txt", "a1", "a2");
  addCheckpoint("c3", 2200, "t2", "A2", "b.txt", "b0", "b2");
  addCheckpoint("c4", 3100, "t3", "A3", "a.txt", "a2", "a3");
  const persisted = [
    message("U1", "user", 1000, "t1", "Create a"),
    message("A1", "assistant", 1001, "t1"),
    message("U2", "user", 2000, "t2", "Change a and b"),
    message("A2", "assistant", 2001, "t2"),
    message("U3", "user", 3000, "t3", "Change a again"),
    message("A3", "assistant", 3001, "t3"),
  ];
  const session: { revert?: Record<string, unknown> } = {};
  const entries = new Map<string, { data: unknown; type: string }>();
  const fixture: Fixture = {
    files,
    events,
    session,
    revertCalls: [],
    rebuilds: 0,
    failWritesFor: new Set(),
    runtime: {},
  };
  let clock = 10_000;
  fixture.runtime = {
    sessionId: "sess",
    workspaceRoot: ROOT,
    rootTraceContext: { traceId: "trace", spanId: "span" },
    branchGeneration: 0,
    runtimeTaskRegistry: { all: () => ({}), setActiveBranchGeneration: () => undefined },
    eventStore: { getEvents: async () => [...events] },
    sessionStore: {
      getSession: async () => ({
        id: "sess",
        taskType: "interactive",
        title: "Task",
        time: { created: 0, updated: 0 },
        ...(session.revert ? { revert: session.revert } : {}),
      }),
      messages: async () => persisted,
      sessionEntries: async ({ type }: { type: string }) =>
        [...entries.values()]
          .filter((entry) => entry.type === type)
          .map((entry) => ({ data: entry.data })),
      saveSessionEntry: async (entry: { id: string; type: string; data: unknown }) => {
        entries.set(entry.id, { data: entry.data, type: entry.type });
      },
      setRevert: async ({ revert }: { revert: Record<string, unknown> }) => {
        fixture.revertCalls.push(revert);
        session.revert = revert;
      },
      listSessions: async () => [],
    },
    artifactStore: {
      readToolResultArtifact: async ({ uri }: { uri: string }) => {
        const content = artifacts.get(uri);
        if (content === undefined) throw new Error(`missing artifact ${uri}`);
        return { content };
      },
      writeToolResultArtifact: async ({ toolCallId, content }: { toolCallId: string; content: string }) => {
        const uri = `artifact://${toolCallId}`;
        artifacts.set(uri, content);
        return { uri };
      },
    },
    fileSystemPort: {
      readTextFile: async ({ path }: { path: string }) => {
        const content = files.get(path);
        if (content === undefined) {
          throw new FileSystemPortError({ code: "not_found", message: "missing", path });
        }
        return { content };
      },
      writeTextFile: async ({ path, content }: { path: string; content: string }) => {
        if (fixture.failWritesFor.has(path)) throw new Error(`disk full: ${path}`);
        files.set(path, content);
      },
      removeFile: async ({ path }: { path: string }) => {
        files.delete(path);
      },
    },
    createEvent: (type: string, payload: unknown) => {
      clock += 1000;
      sequence += 1;
      return {
        id: `evt_${sequence}`,
        sessionId: "sess",
        type,
        payload,
        timestamp: new Date(clock),
        sequenceNumber: sequence,
      };
    },
    appendEvent: async (event: SessionEvent) => {
      events.push(event);
    },
  };
  return fixture;
}

function withConversationEffects<T>(fixture: Fixture, run: () => Promise<T>): Promise<T> {
  const original = { ...checkpointConversationEffects };
  checkpointConversationEffects.cancelRemovedBranchBackgroundTasks = async () => undefined;
  checkpointConversationEffects.rebuildConversationDerivedState = async () => {
    fixture.rebuilds += 1;
  };
  return run().finally(() => Object.assign(checkpointConversationEffects, original));
}

const list = (fixture: Fixture) => listCheckpointTree.call(fixture.runtime as never);
const preview = (fixture: Fixture, checkpointId: string) =>
  previewCheckpointRestore.call(fixture.runtime as never, { checkpointId });
const apply = (
  fixture: Fixture,
  checkpointId: string,
  mode: "both" | "files" | "conversation",
  externalEdits?: "keep" | "overwrite",
) =>
  applyCheckpointRestore.call(fixture.runtime as never, {
    checkpointId,
    mode,
    ...(externalEdits ? { externalEdits } : {}),
  });

test("the timeline has start, one entry per turn and one per tool batch", async () => {
  const fixture = createFixture();
  const tree = await list(fixture);
  assert.deepEqual(
    tree.items.map((item) => item.id),
    ["start", "turn:U1", "step:c1", "turn:U2", "step:c3", "turn:U3", "step:c4"],
  );
  const turn2 = tree.items.find((item) => item.id === "turn:U2");
  assert.equal(turn2?.kind, "turn");
  assert.deepEqual(
    turn2?.kind === "turn" ? turn2.files.map((file) => file.path) : [],
    ["a.txt", "b.txt"],
  );
  assert.equal(turn2?.kind === "turn" ? turn2.preview : "", "Change a and b");
  assert.equal(tree.running, false);
  // Row 3408: turns and steps name their messages, so the scrubber can find their tool calls.
  assert.deepEqual(turn2?.kind === "turn" ? turn2.messageIds : undefined, ["U2", "A2"]);
  const step = tree.items.find((item) => item.id === "step:c3");
  assert.deepEqual(step?.kind === "step" ? step.messageIds : undefined, ["A2-tools"], "the assistant message that called the tools");
});

test("the preview lists every file that changes and the turns that leave the conversation", async () => {
  const fixture = createFixture();
  const result = await preview(fixture, "turn:U1");
  assert.ok(result);
  assert.deepEqual(
    result.files.map((file) => [file.path, file.status]),
    [
      ["a.txt", "restore"],
      ["b.txt", "restore"],
    ],
  );
  assert.equal(result.conversation?.removedTurnCount, 2);
  assert.deepEqual(result.modes.both, { available: true });
  const start = await preview(fixture, "start");
  assert.deepEqual(
    start?.files.map((file) => [file.path, file.status]),
    [
      ["a.txt", "delete"],
      ["b.txt", "restore"],
    ],
  );
  assert.equal(await preview(fixture, "turn:nope"), null);
});

test("files-only restore leaves the conversation, and redo re-applies the undone files", async () => {
  const fixture = createFixture();
  const restored = await apply(fixture, "turn:U1", "files");
  assert.equal(restored.applied, true);
  assert.equal(fixture.files.get(`${ROOT}/a.txt`), "a1");
  assert.equal(fixture.files.get(`${ROOT}/b.txt`), "b0");
  assert.equal(fixture.revertCalls.length, 0);

  const tree = await list(fixture);
  const branch = tree.items.find((item) => item.kind === "branch");
  assert.ok(branch && branch.kind === "branch");
  assert.equal(branch.targetId, "turn:U1");
  assert.deepEqual(
    branch.undoneTurns.map((turn) => turn.turnIndex),
    [2, 3],
  );

  const redoPreview = await preview(fixture, branch.id);
  assert.equal(redoPreview?.modes.conversation.reason, "conversationNotChangedByRestore");
  const redo = await apply(fixture, branch.id, "files");
  assert.equal(redo.applied, true);
  assert.equal(fixture.files.get(`${ROOT}/a.txt`), "a3");
  assert.equal(fixture.files.get(`${ROOT}/b.txt`), "b2");
  // The redo is itself a branch, listed right after the branch it re-applied.
  const ids = (await list(fixture)).items.map((item) => item.id);
  const branchIndex = ids.indexOf(branch.id);
  const after = (await list(fixture)).items[branchIndex + 1];
  assert.equal(after?.kind === "branch" ? after.redoOf : undefined, branch.id);
  assert.deepEqual(after?.kind === "branch" ? after.undoneTurns : null, []);
});

test("a file edited outside the agent blocks the restore until the user chooses", async () => {
  const fixture = createFixture();
  fixture.files.set(`${ROOT}/b.txt`, "user edit");
  const result = await preview(fixture, "turn:U1");
  assert.equal(result?.externalEditCount, 1);
  assert.equal(result?.files.find((file) => file.path === "b.txt")?.status, "externalEdit");

  const blocked = await apply(fixture, "turn:U1", "files");
  assert.equal(blocked.applied, false);
  assert.equal(blocked.applied ? "" : blocked.reason, "externalEdits");
  assert.equal(fixture.files.get(`${ROOT}/a.txt`), "a3");
  assert.equal(fixture.files.get(`${ROOT}/b.txt`), "user edit");

  const kept = await apply(fixture, "turn:U1", "files", "keep");
  assert.equal(kept.applied, true);
  assert.equal(fixture.files.get(`${ROOT}/a.txt`), "a1");
  assert.equal(fixture.files.get(`${ROOT}/b.txt`), "user edit");
});

test("overwriting an external edit saves it, and redo brings the user's version back", async () => {
  const fixture = createFixture();
  fixture.files.set(`${ROOT}/b.txt`, "user edit");
  const overwritten = await apply(fixture, "turn:U1", "files", "overwrite");
  assert.equal(overwritten.applied, true);
  assert.equal(fixture.files.get(`${ROOT}/b.txt`), "b0");
  const branch = (await list(fixture)).items.find((item) => item.kind === "branch");
  assert.ok(branch);
  const redo = await apply(fixture, branch.id, "files");
  assert.equal(redo.applied, true);
  assert.equal(fixture.files.get(`${ROOT}/b.txt`), "user edit");
  assert.equal(fixture.files.get(`${ROOT}/a.txt`), "a3");
});

test("conversation restore commits a branch cut and redo re-activates the undone turns", async () => {
  const fixture = createFixture();
  await withConversationEffects(fixture, async () => {
    const restored = await apply(fixture, "turn:U1", "conversation");
    assert.equal(restored.applied, true);
    assert.equal(restored.applied && restored.conversationChanged, true);
    assert.deepEqual(fixture.revertCalls.at(-1)?.keptMessageIDs, ["U1", "A1"]);
    assert.equal(fixture.files.get(`${ROOT}/a.txt`), "a3");
    assert.equal(fixture.rebuilds, 1);

    const tree = await list(fixture);
    assert.deepEqual(
      tree.items.filter((item) => item.kind === "turn").map((item) => item.id),
      ["turn:U1"],
    );
    const branch = tree.items.find((item) => item.kind === "branch");
    assert.ok(branch && branch.kind === "branch" && branch.conversationChanged);

    const redo = await apply(fixture, branch.id, "conversation");
    assert.equal(redo.applied, true);
    assert.deepEqual(fixture.revertCalls.at(-1)?.keptMessageIDs, ["U1", "A1", "U2", "A2", "U3", "A3"]);
    const after = await list(fixture);
    assert.equal(after.items.filter((item) => item.kind === "turn").length, 3);
  });
});

test("both mode puts written files back when the conversation commit fails", async () => {
  const fixture = createFixture();
  const original = { ...checkpointConversationEffects };
  checkpointConversationEffects.cancelRemovedBranchBackgroundTasks = async () => {
    throw new Error("background task still running");
  };
  try {
    const result = await apply(fixture, "turn:U1", "both");
    assert.equal(result.applied, false);
    assert.equal(result.applied ? "" : result.reason, "writeFailed");
  } finally {
    Object.assign(checkpointConversationEffects, original);
  }
  assert.equal(fixture.files.get(`${ROOT}/a.txt`), "a3");
  assert.equal(fixture.files.get(`${ROOT}/b.txt`), "b2");
  assert.equal(fixture.revertCalls.length, 0);
  assert.equal((await list(fixture)).items.some((item) => item.kind === "branch"), false);
});

test("a failed write rolls back files that were already written", async () => {
  const fixture = createFixture();
  fixture.failWritesFor.add(`${ROOT}/b.txt`);
  const result = await apply(fixture, "turn:U1", "files");
  assert.equal(result.applied, false);
  assert.equal(fixture.files.get(`${ROOT}/a.txt`), "a3");
});

test("a step checkpoint restores files only", async () => {
  const fixture = createFixture();
  const result = await preview(fixture, "step:c3");
  assert.equal(result?.modes.conversation.reason, "conversationInsideTurn");
  assert.equal(result?.modes.both.available, false);
  const restored = await apply(fixture, "step:c3", "files");
  assert.equal(restored.applied, true);
  assert.equal(fixture.files.get(`${ROOT}/a.txt`), "a2");
  assert.equal(fixture.files.get(`${ROOT}/b.txt`), "b2");
});

test("restores are refused while a turn is running", async () => {
  const fixture = createFixture();
  fixture.runtime.activeTurn = { turnId: "t4" };
  const result = await apply(fixture, "turn:U1", "files");
  assert.equal(result.applied ? "" : result.reason, "running");
  assert.equal(fixture.files.get(`${ROOT}/a.txt`), "a3");
});

test("conversation redo is unavailable after a later edit cut a message of that branch", async () => {
  const fixture = createFixture();
  await withConversationEffects(fixture, async () => {
    await apply(fixture, "turn:U2", "conversation");
    const branch = (await list(fixture)).items.find((item) => item.kind === "branch");
    assert.ok(branch);
    fixture.events.push({
      id: "evt_edit",
      sessionId: "sess",
      type: SessionEventType.RewindTriggered,
      timestamp: new Date(Date.now() + 60_000),
      sequenceNumber: 999,
      payload: {
        rewindId: "rewind_edit",
        scope: "conversation",
        strategy: "active_chain",
        targetMessageId: "U2",
        branchCutAfterMessageId: "A3",
        branchGeneration: 5,
      },
    } as unknown as SessionEvent);
    const result = await preview(fixture, branch.id);
    assert.equal(result?.modes.conversation.reason, "conversationEditedLater");
  });
});

test("planning folds records per path and classifies external edits", () => {
  const record = (id: string, time: number, path: string, before: string | null, after: string) =>
    ({
      id,
      kind: "tool",
      time,
      sequence: time,
      toolName: "Edit",
      shell: false,
      changes: [{ path, before, after }],
    }) satisfies FileHistoryRecord;
  const records = [record("r1", 1, "x", null, "1"), record("r2", 2, "x", "1", "2")];
  const plan = planPathTargets(recordsAfterBoundary(records, { kind: "all" }));
  const planned = plan.paths.get("x");
  assert.equal(planned?.target, null);
  assert.equal(planned?.expected, "2");
  assert.equal(classifyPlannedPath(planned!, { exists: true, content: "2" }).status, "delete");
  assert.equal(classifyPlannedPath(planned!, { exists: false, content: null }).status, "unchanged");
  assert.equal(classifyPlannedPath(planned!, { exists: true, content: "3" }).status, "externalEdit");
  assert.equal(classifyPlannedPath(planned!, { error: "EACCES" }).status, "unreadable");
  const shell = planPathTargets([{ ...record("s1", 3, "y", "a", "b"), toolName: "Bash", shell: true }]);
  assert.deepEqual([...shell.notTracked.keys()], ["y"]);
  assert.equal(shell.paths.size, 0);
  assert.deepEqual(
    conversationKeepForTurn(
      [
        { id: "u1", startsTurn: true, createdAt: 1 },
        { id: "a1", startsTurn: false, createdAt: 2 },
        { id: "u2", startsTurn: true, createdAt: 3 },
      ],
      "u1",
    ),
    ["u1", "a1"],
  );
});

// Row 3408 (specs/trajectory-time-travel-row3408.md): the scrubber reads the file state at any
// checkpoint from the same history the restore uses, and reading never touches the workspace.
test("file state at every checkpoint follows the history and leaves the workspace untouched", async () => {
  const fixture = createFixture();
  const before = new Map(fixture.files);
  const eventCount = fixture.events.length;
  const read = async (checkpointId: string) => {
    const result = await readCheckpointFileState.call(fixture.runtime as never, { checkpointId });
    return result?.files.map((file) => [file.path, file.omitted ?? file.content]);
  };
  assert.deepEqual(await read("start"), [
    ["a.txt", null],
    ["b.txt", "b0"],
  ]);
  assert.deepEqual(await read("turn:U1"), [
    ["a.txt", "a1"],
    ["b.txt", "b0"],
  ]);
  assert.deepEqual(await read("step:c3"), [
    ["a.txt", "a2"],
    ["b.txt", "b2"],
  ]);
  assert.deepEqual(await read("turn:U3"), [
    ["a.txt", "a3"],
    ["b.txt", "b2"],
  ]);
  assert.equal(await read("turn:nope"), undefined);
  assert.deepEqual(fixture.files, before);
  assert.equal(fixture.events.length, eventCount);
});

test("file state marks unrecorded results, large files and shell changes", () => {
  const records: FileHistoryRecord[] = [
    { id: "r1", kind: "tool", time: 1, sequence: 1, toolName: "Write", shell: false,
      changes: [{ path: "/ws/big.txt", before: null, after: "x".repeat(32) }] },
    { id: "r2", kind: "tool", time: 2, sequence: 2, toolName: "Edit", shell: false,
      changes: [{ path: "/ws/lost.txt", before: "old", after: undefined }] },
    { id: "r3", kind: "tool", time: 3, sequence: 3, toolName: "Bash", shell: true,
      changes: [{ path: "/ws/sh.txt", before: null, after: "s" }] },
  ];
  const state = fileStateAtBoundary(records, { kind: "after", position: { time: 3, sequence: 3 } }, 16);
  assert.deepEqual(state.files, [
    { path: "/ws/big.txt", omitted: "tooLarge" },
    { path: "/ws/lost.txt", omitted: "unrecorded" },
  ]);
  assert.deepEqual(state.notTracked, [{ path: "/ws/sh.txt", toolNames: ["Bash"] }]);
  const earlier = fileStateAtBoundary(records, { kind: "after", position: { time: 1, sequence: 1 } }, 16);
  assert.deepEqual(earlier.files, [
    { path: "/ws/big.txt", omitted: "tooLarge" },
    { path: "/ws/lost.txt", content: "old" },
  ]);
});
