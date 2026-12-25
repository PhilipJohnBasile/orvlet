// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/task-memory-switch.test.ts
// Per-task memory switch (specs/instruction-controls.md): the switch only turns project memory off
// (never on where Settings, a temporary chat or the task type turned it off), it is stored as a
// session entry and restored by a new runtime, it clears the memory root and index for the next
// request, and extraction finds no memory root while it is off. Also the truncation notice.
import assert from "node:assert/strict";
import test from "node:test";
import { instructionTruncationNotice } from "../src/context/sections/request-user-context.ts";
import { resolveEnabledProjectMemoryRoot } from "../src/runtime/helpers/project-memory.ts";
import {
  SESSION_ENTRY_TASK_MEMORY,
  getTaskMemoryState,
  restoreTaskMemorySelection,
  setTaskMemorySelection,
} from "../src/runtime/task-memory.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";

interface Entry {
  id: string;
  type: string;
  data: unknown;
}

function fakeRuntime(options: { memoryEnabled?: boolean; taskType?: string; entries?: Entry[]; failRead?: boolean } = {}) {
  const entries = options.entries ?? [];
  const runtime = {
    sessionId: "sess_memory",
    workspaceRoot: "/work/project",
    contextInitialized: true,
    memoryRoot: "stale-root" as string | undefined,
    memoryIndexContent: "stale index" as string | undefined,
    cachedTools: [] as unknown[] | null,
    rootTraceContext: { traceId: "t" },
    config: {
      taskType: options.taskType ?? "interactive",
      memory: { enabled: options.memoryEnabled ?? true, cliStorageRoot: "/store" },
    } as Record<string, unknown>,
    sessionStore: {
      saveSessionEntry: async (entry: Entry) => {
        const index = entries.findIndex((existing) => existing.id === entry.id);
        if (index >= 0) entries[index] = entry;
        else entries.push(entry);
      },
      sessionEntries: async (query: { type: string }) => {
        if (options.failRead) throw new Error("store unavailable");
        return entries.filter((entry) => entry.type === query.type);
      },
    },
    async loadProjectMemoryRoot() {
      return resolveEnabledProjectMemoryRoot(this.config as never, this.workspaceRoot);
    },
    logger: { warn: () => undefined },
  };
  return { runtime: runtime as unknown as AgentRuntimeInternal & typeof runtime, entries };
}

test("the switch never enables memory that is off, and has no state without memory", async () => {
  const off = fakeRuntime({ memoryEnabled: false });
  assert.equal(getTaskMemoryState(off.runtime), undefined);
  assert.deepEqual(await setTaskMemorySelection(off.runtime, true), { status: "unavailable" });
  const child = fakeRuntime({ taskType: "subagent_child" });
  assert.equal(getTaskMemoryState(child.runtime), undefined, "subagents have no project memory of their own");
  assert.equal(off.entries.length, 0, "nothing is stored when memory is unavailable");
});

test("turning memory off persists, clears the root and index, and extraction finds no root", async () => {
  const { runtime, entries } = fakeRuntime();
  assert.deepEqual(getTaskMemoryState(runtime), { enabled: true });
  assert.ok(resolveEnabledProjectMemoryRoot(runtime.config as never, runtime.workspaceRoot));
  const result = await setTaskMemorySelection(runtime, false);
  assert.deepEqual(result, { status: "applied", enabled: false, changed: true });
  assert.deepEqual(entries.map((entry) => [entry.type, entry.data]), [[SESSION_ENTRY_TASK_MEMORY, { enabled: false }]]);
  assert.equal(runtime.memoryRoot, undefined, "no memory root for the tools or the prompt");
  assert.equal(runtime.memoryIndexContent, undefined, "no MEMORY.md index in the next request");
  assert.equal(runtime.cachedTools, null);
  assert.equal(
    resolveEnabledProjectMemoryRoot(runtime.config as never, runtime.workspaceRoot),
    undefined,
    "extraction resolves the same root and therefore skips the task",
  );
  assert.deepEqual(getTaskMemoryState(runtime), { enabled: false });
  assert.deepEqual(await setTaskMemorySelection(runtime, false), { status: "applied", enabled: false, changed: false });
  assert.equal(entries.length, 1, "the same value again is a no-op");
  await setTaskMemorySelection(runtime, true);
  assert.ok(runtime.memoryRoot, "turning it on again restores the root");
});

test("a new runtime restores the task's choice; an unreadable choice fails closed", async () => {
  const stored = [{ id: "sess_memory:runtime:task_memory", type: SESSION_ENTRY_TASK_MEMORY, data: { enabled: false } }];
  const resumed = fakeRuntime({ entries: stored });
  await restoreTaskMemorySelection(resumed.runtime);
  assert.deepEqual(getTaskMemoryState(resumed.runtime), { enabled: false });
  const broken = fakeRuntime({ failRead: true });
  await restoreTaskMemorySelection(broken.runtime);
  assert.deepEqual(getTaskMemoryState(broken.runtime), { enabled: false });
  const fresh = fakeRuntime();
  await restoreTaskMemorySelection(fresh.runtime);
  assert.deepEqual(getTaskMemoryState(fresh.runtime), { enabled: true });
});

test("the truncation notice names the file, its size and what was loaded", () => {
  const base = { scope: "workspace" as const, filePath: "/p/AGENTS.md", fileName: "AGENTS.md", content: "x" };
  assert.equal(
    instructionTruncationNotice({ ...base, bytesRead: 102400, sizeBytes: 153600, truncated: true, limitBytes: 102400 }),
    "[Truncated: AGENTS.md is 150 KB; only the first 100 KB were loaded. The rest of this file was not read.]",
  );
  assert.equal(
    instructionTruncationNotice({ ...base, content: "", bytesRead: 0, sizeBytes: 2048, truncated: true, notLoaded: true }),
    "[Not loaded: AGENTS.md is 2 KB; the instruction files of this task together exceed 200 KB.]",
  );
});
