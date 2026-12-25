// Session recap (specs/session-recap.md): the pure recap of rows since the user last looked, and
// the per-task last-seen store.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sessionRecap.row1736.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { buildSessionRecap, formatSessionRecap, recapHasAgentActivity } from "../src/session-recap/sessionRecap.js";
import {
  TASK_LAST_SEEN_MAX_ENTRIES,
  readTaskLastSeen,
  resetTaskLastSeenMemoryForTest,
  writeTaskLastSeen,
  type LastSeenStorage,
} from "../src/session-recap/sessionLastSeen.js";

let seq = 0;
const base = (kind: string, turnId: string, createdAt: number, extra: Record<string, unknown> = {}) =>
  ({ rowId: (seq += 1), turnId, createdAt, createdAtSeq: seq, kind, ...extra }) as unknown as ConversationRow;
const tool = (turnId: string, at: number, toolName: string, extra: Record<string, unknown> = {}) =>
  base("toolCall", turnId, at, { toolCallId: `c${seq}`, toolName, status: "success", inputText: "{}", ...extra });

const rows: ConversationRow[] = [
  base("userInput", "t1", 100, { text: "old question" }),
  base("assistantText", "t1", 110, { text: "Old answer", state: "complete" }),
  // Since 1000:
  base("turnHeader", "t2", 1001, { origin: "backgroundResult" }),
  tool("t2", 1002, "Bash"),
  tool("t2", 1003, "Bash", { status: "error", error: { code: "x", message: "boom" } }),
  tool("t2", 1004, "Edit", { output: { text: "ok", display: { kind: "file_diff", filePath: "/p/a.ts", additions: 1, deletions: 0, structuredPatch: [] } } }),
  tool("t3", 1005, "Edit", { display: { kind: "file_diffs", files: [{ filePath: "/p/a.ts", additions: 1, deletions: 1 }, { filePath: "/p/b.ts", additions: 2, deletions: 0 }] } }),
  tool("t3", 1006, "Read"),
  tool("t3", 1007, "Bash"),
  base("subagent", "t3", 1008, { subagentType: "Explore", status: "success", summaryText: "done" }),
  base("assistantText", "t3", 1009, { text: "Tests pass now.\nDetails follow.", state: "complete" }),
];

test("the recap counts what happened after the last-seen time", () => {
  const recap = buildSessionRecap(rows, 1000, { pendingInteractions: [], control: { phase: "idle" } } as never)!;
  assert.equal(recap.turnCount, 2);
  assert.equal(recap.toolCallCount, 6);
  assert.deepEqual(recap.topTools, [{ name: "Bash", count: 3 }, { name: "Edit", count: 2 }, { name: "Read", count: 1 }]);
  assert.equal(recap.filesChanged, 2);
  assert.equal(recap.failedToolCalls, 1);
  assert.equal(recap.subagentsStarted, 1);
  assert.equal(recap.latest, "Tests pass now.");
  assert.equal(recap.waiting, undefined);
  const lines = formatSessionRecap(recap, (at) => `T${at}`);
  assert.equal(lines.heading, "While you were away (since T1000)");
  assert.deepEqual(lines.facts, ["2 turns", "6 tool calls: Bash 3, Edit 2, Read 1", "2 files changed", "1 failed tool call", "1 subagent started"]);
});

test("nothing new is null; only the user's own message is not agent activity", () => {
  assert.equal(buildSessionRecap(rows, 5000), null);
  const own = [...rows, base("userInput", "t4", 6000, { text: "hi" }), base("turnHeader", "t4", 6000, { origin: "userInput" })];
  assert.equal(recapHasAgentActivity(own, 5000), false);
  assert.equal(recapHasAgentActivity(rows, 1000), true);
});

test("a ready turn brief is preferred, private text is never quoted, and waiting states are named", () => {
  const withBrief = [
    ...rows,
    base("turnHeader", "t5", 2000, { origin: "userInput", brief: { status: "ready", text: "Fixed the flaky test and pushed nothing." } }),
  ];
  assert.equal(buildSessionRecap(withBrief, 1000)!.latest, "Fixed the flaky test and pushed nothing.");
  const privateOnly = [base("assistantText", "t6", 3000, { text: "secret output", state: "complete", privateShell: true })];
  const recap = buildSessionRecap(privateOnly, 2500)!;
  assert.equal(recap.latest, undefined);
  assert.equal(recap.turnCount, 1);
  assert.equal(buildSessionRecap(rows, 1000, { pendingInteractions: [{ kind: "permission" }], control: { phase: "running" } } as never)!.waiting, "approval");
  assert.equal(buildSessionRecap(rows, 1000, { pendingInteractions: [{ kind: "userInput" }], control: { phase: "running" } } as never)!.waiting, "answer");
  assert.equal(buildSessionRecap(rows, 1000, { pendingInteractions: [], control: { phase: "running" } } as never)!.waiting, "working");
  assert.equal(formatSessionRecap(buildSessionRecap(rows, 1000, { pendingInteractions: [{ kind: "permission" }], control: { phase: "running" } } as never)!, String).waiting, "Waiting for your approval");
  const long = buildSessionRecap([base("assistantText", "t7", 9000, { text: "y".repeat(400), state: "complete" })], 8000)!;
  assert.ok(long.latest!.length <= 200);
});

class MemoryStorage implements LastSeenStorage {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

test("last-seen times are kept per workspace key and task, survive a new window and are capped", () => {
  resetTaskLastSeenMemoryForTest();
  const storage = new MemoryStorage();
  writeTaskLastSeen(storage, "remote:host-a", "task-1", 111);
  writeTaskLastSeen(storage, "/Users/me/project", "task-1", 222);
  resetTaskLastSeenMemoryForTest(); // a new window or a relaunch: only storage remains
  assert.equal(readTaskLastSeen(storage, "remote:host-a", "task-1"), 111);
  assert.equal(readTaskLastSeen(storage, "/Users/me/project", "task-1"), 222, "the same task id in another workspace is separate");
  assert.equal(readTaskLastSeen(storage, "remote:host-a", "task-2"), null);
  for (let index = 0; index < TASK_LAST_SEEN_MAX_ENTRIES + 20; index += 1) writeTaskLastSeen(storage, "w", `t${index}`, 1000 + index);
  const stored = JSON.parse(storage.getItem("orvlet.taskLastSeen.v1")!) as Record<string, number>;
  assert.equal(Object.keys(stored).length, TASK_LAST_SEEN_MAX_ENTRIES);
  assert.ok(!Object.values(stored).includes(111), "the oldest entries are dropped");
});

test("unreadable or refusing storage means unknown, and the in-memory value still stands", () => {
  resetTaskLastSeenMemoryForTest();
  const broken: LastSeenStorage = { getItem: () => "{not json", setItem: () => { throw new Error("quota"); } };
  assert.equal(readTaskLastSeen(broken, "w", "t"), null);
  writeTaskLastSeen(broken, "w", "t", 42);
  assert.equal(readTaskLastSeen(broken, "w", "t"), 42);
  assert.equal(readTaskLastSeen(null, "w", "other"), null);
});
