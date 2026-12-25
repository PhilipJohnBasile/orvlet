// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-extraction-direct-write.test.ts
// specs/agent-memory.md, "The main agent's own memory changes end the window": a window in which the
// main agent already changed memory (a completed MemoryRetain or MemoryEdit, or a Write/Edit inside the
// memory folder) is not extracted again, and the cursor moves past it. A refused, failed or cancelled
// memory tool call, MemoryRecall, and a Write outside the folder do not end the window.
import assert from "node:assert/strict";
import test from "node:test";
import type { MessageId, MessageWithParts, SessionId } from "@orvlet/contracts";
import { buildMemoryExtractionPrompt, createMemoryExtractionScheduler, type MemoryExtractionSnapshot } from "../src/memory/extraction.ts";
import { completedToolPartMetadata } from "../src/runtime/methods/tool-part-metadata.ts";

const SESSION = "session-1" as SessionId;
const MEMORY_ROOT = "/home/me/.orvlet/cli/memories/projects/project-0123456789abcdef/memory";

function user(id: string, text: string): MessageWithParts {
  const messageID = id as MessageId;
  return {
    info: { id: messageID, sessionID: SESSION, role: "user", time: { created: 1 }, agent: "orvlet-agent" },
    parts: [{ id: `${id}-text`, sessionID: SESSION, messageID, type: "text", text }],
  } as MessageWithParts;
}

type ToolState =
  | { status: "completed"; metadata?: Record<string, unknown> }
  | { status: "error" };

function assistantWithTool(id: string, tool: string, input: Record<string, unknown>, state: ToolState): MessageWithParts {
  const messageID = id as MessageId;
  const toolState =
    state.status === "completed"
      ? { status: "completed", input, output: "result", title: tool, metadata: state.metadata ?? {}, time: { start: 1, end: 2 } }
      : { status: "error", input, error: "The user denied this action.", time: { start: 1, end: 2 } };
  return {
    info: { id: messageID, sessionID: SESSION, role: "assistant", time: { created: 2 } },
    parts: [
      { id: `${id}-tool`, sessionID: SESSION, messageID, type: "tool", tool, callID: `${id}-call`, state: toolState },
      { id: `${id}-text`, sessionID: SESSION, messageID, type: "text", text: "Done." },
    ],
  } as unknown as MessageWithParts;
}

function snapshot(messages: MessageWithParts[]): MemoryExtractionSnapshot {
  return {
    boundaryMessageId: messages.at(-1)!.info.id,
    durableMessages: messages,
    memoryRoot: MEMORY_ROOT,
    workingDirectory: "/project",
    workspaceRoot: "/project",
  };
}

async function extractedCounts(snapshots: MemoryExtractionSnapshot[]): Promise<number[]> {
  const counts: number[] = [];
  const scheduler = createMemoryExtractionScheduler(async ({ messageCount }) => {
    counts.push(messageCount);
    return "success";
  });
  for (const value of snapshots) {
    scheduler.schedule(value);
    await scheduler.drain();
  }
  return counts;
}

const REMEMBER = "Please remember that the release codename is Bluefinch-4821.";
const retained = { name: "release-codename", description: "Release codename", content: "Bluefinch-4821" };
const success = { status: "completed" as const, metadata: { schemaVersion: 1, memoryTool: { status: "success" } } };

test("a completed MemoryRetain that saved the fact ends the window; a later turn is extracted on its own", async () => {
  const first = [user("u1", REMEMBER), assistantWithTool("a1", "MemoryRetain", retained, success)];
  assert.deepEqual(await extractedCounts([snapshot(first)]), [], "not saved a second time");
  const second = [...first, user("u2", "Also note that I prefer tabs over spaces."), assistantWithTool("a2", "Read", { file_path: "/project/a.ts" }, { status: "completed" })];
  assert.deepEqual(await extractedCounts([snapshot(first), snapshot(second)]), [2], "the cursor moved past the skipped window");
});

test("a completed MemoryEdit that changed memory ends the window", async () => {
  const history = [user("u1", "Please forget the old deploy note."), assistantWithTool("a1", "MemoryEdit", { action: "forget", name: "deploy-note" }, success)];
  assert.deepEqual(await extractedCounts([snapshot(history)]), []);
});

test("a refused, failed, cancelled or legacy memory tool call still runs extraction", async () => {
  const cases: Array<[string, ToolState]> = [
    ["failed (for example the secret guard)", { status: "completed", metadata: { schemaVersion: 1, memoryTool: { status: "failed" } } }],
    ["memory off", { status: "completed", metadata: { schemaVersion: 1, memoryTool: { status: "unavailable" } } }],
    ["denied or cancelled", { status: "error" }],
    ["persisted before the status existed", { status: "completed", metadata: { schemaVersion: 1 } }],
  ];
  for (const [label, state] of cases) {
    const history = [user("u1", REMEMBER), assistantWithTool("a1", "MemoryRetain", retained, state)];
    assert.deepEqual(await extractedCounts([snapshot(history)]), [2], label);
  }
});

test("MemoryRecall never ends the window", async () => {
  const history = [user("u1", REMEMBER), assistantWithTool("a1", "MemoryRecall", { query: "codename" }, success)];
  assert.deepEqual(await extractedCounts([snapshot(history)]), [2]);
});

test("a Write inside the memory folder ends the window; a Write elsewhere does not", async () => {
  const inside = [user("u1", REMEMBER), assistantWithTool("a1", "Write", { file_path: `${MEMORY_ROOT}/release-codename.md`, content: "x" }, { status: "completed" })];
  assert.deepEqual(await extractedCounts([snapshot(inside)]), []);
  const outside = [user("u1", REMEMBER), assistantWithTool("a1", "Write", { file_path: "/project/notes.md", content: "x" }, { status: "completed" })];
  assert.deepEqual(await extractedCounts([snapshot(outside)]), [2]);
});

test("a denied, failed or cancelled Write or Edit inside the memory folder still runs extraction (row 566)", async () => {
  for (const tool of ["Write", "Edit"]) {
    for (const state of [{ status: "error" }, { status: "pending" }, { status: "running" }] as unknown as ToolState[]) {
      const history = [user("u1", REMEMBER), assistantWithTool("a1", tool, { file_path: `${MEMORY_ROOT}/release-codename.md`, content: "x" }, state)];
      assert.deepEqual(await extractedCounts([snapshot(history)]), [2], `${tool} ${(state as { status: string }).status}`);
    }
  }
});

test("the runtime persists the memory tool's result status with the completed tool part", () => {
  const base = { toolCallId: "call_1", durationMs: 1, startedAt: new Date(1), completedAt: new Date(2) };
  const saved = completedToolPartMetadata({ ...base, toolName: "MemoryRetain", success: true, output: { status: "success", text: "Saved memory release-codename.", names: ["release-codename"] } } as never);
  assert.deepEqual((saved as { memoryTool?: unknown }).memoryTool, { status: "success" });
  const refused = completedToolPartMetadata({ ...base, toolName: "MemoryEdit", success: true, output: { status: "failed", text: "Refused." } } as never);
  assert.deepEqual((refused as { memoryTool?: unknown }).memoryTool, { status: "failed" });
  const other = completedToolPartMetadata({ ...base, toolName: "Read", success: true, output: { status: "success", text: "x" } } as never);
  assert.equal("memoryTool" in other, false, "only the memory tools carry the field");
  const recall = completedToolPartMetadata({ ...base, toolName: "MemoryRecall", success: true, output: { status: "success", text: "x" } } as never);
  assert.equal("memoryTool" in recall, false, "a read-only memory tool changes nothing");
});

test("the extraction prompt names only the memory tools the task offers (Compact offers MemoryRetain alone, row 566)", () => {
  const compact = buildMemoryExtractionPrompt({ manifest: [], messageCount: 2, memoryToolsAvailable: true, memoryEditAvailable: false });
  assert.match(compact, /Available tools: MemoryRetain, Read/u);
  assert.match(compact, /Use MemoryRetain to save or update facts \(pass an existing memory's name to update it\)/u);
  assert.doesNotMatch(compact, /MemoryEdit|MemoryRecall/u);
  const full = buildMemoryExtractionPrompt({ manifest: [], messageCount: 2, memoryToolsAvailable: true, memoryEditAvailable: true });
  assert.match(full, /Available tools: MemoryRecall, MemoryReflect, MemoryRetain, MemoryEdit, Read/u);
  assert.match(full, /MemoryEdit to edit or forget them/u);
  const none = buildMemoryExtractionPrompt({ manifest: [], messageCount: 2 });
  assert.doesNotMatch(none, /Available tools: MemoryRetain|Use MemoryRetain/u);
});
