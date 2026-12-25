// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/context-limit.row2624.test.ts
// Per-session context limit (specs/composer-controls.md, "Context size of a running task", row 2624): persisted before it
// changes, recorded on ModelSelected with the additive contextLimit, restored on resume, and clamping the chat model's window.
import assert from "node:assert/strict";
import test from "node:test";
import { SESSION_ENTRY_CONTEXT_LIMIT, type SessionEntryInfo } from "@orvlet/contracts";
import {
  applyContextLimitForStep,
  effectiveContextWindow,
  getContextLimit,
  normalizeContextLimit,
  restoreContextLimit,
  setContextLimit,
} from "../src/runtime/methods/context-limit.ts";

function fakeRuntime(options: { failSave?: boolean } = {}) {
  const entries: SessionEntryInfo[] = [];
  const selected: Array<Record<string, unknown>> = [];
  const runtime = {
    sessionId: "session",
    sessionPersisted: true,
    taskContextLimit: undefined as number | undefined,
    rootTraceContext: { traceId: "trace" },
    sessionStore: {
      saveSessionEntry: async (entry: SessionEntryInfo) => {
        if (options.failSave) throw new Error("disk full");
        entries.push(entry);
      },
      sessionEntries: async (input: { type?: string }) => entries.filter((entry) => entry.type === input.type),
    },
    getSessionModelSelection: () => ({ providerId: "local", modelId: "qwen" }),
    emitModelSelected: async (event: Record<string, unknown>) => {
      selected.push(event);
    },
  };
  return { runtime: runtime as never, raw: runtime, entries, selected };
}

test("setting a limit persists, records ModelSelected with contextLimit and applies while a turn runs", async () => {
  const { runtime, raw, entries, selected } = fakeRuntime();
  assert.equal(getContextLimit.call(runtime), null);
  const result = await setContextLimit.call(runtime, { tokens: 8192 });
  assert.deepEqual(result, { changed: true, tokens: 8192 });
  assert.equal(raw.taskContextLimit, 8192);
  assert.equal(entries.at(-1)?.type, SESSION_ENTRY_CONTEXT_LIMIT);
  assert.deepEqual(entries.at(-1)?.data, { tokens: 8192 });
  assert.equal(selected.length, 1);
  assert.equal(selected[0]?.contextLimit, 8192);
});

test("the same value is unchanged and records nothing; null clears; bad values are refused", async () => {
  const { runtime, entries, selected } = fakeRuntime();
  await setContextLimit.call(runtime, { tokens: 4096 });
  const again = await setContextLimit.call(runtime, { tokens: 4096 });
  assert.equal(again.changed, false);
  assert.equal(entries.length, 1);
  assert.equal(selected.length, 1);
  const cleared = await setContextLimit.call(runtime, { tokens: null });
  assert.deepEqual(cleared, { changed: true, tokens: null });
  assert.equal(selected.at(-1)?.contextLimit, null);
  await assert.rejects(setContextLimit.call(runtime, { tokens: 100 }), /512/u);
  await assert.rejects(setContextLimit.call(runtime, { tokens: 1.5 }), /whole number/u);
});

test("a failed save changes nothing", async () => {
  const { runtime, raw, selected } = fakeRuntime({ failSave: true });
  await assert.rejects(setContextLimit.call(runtime, { tokens: 8192 }), /disk full/u);
  assert.equal(raw.taskContextLimit, undefined);
  assert.equal(selected.length, 0);
});

test("resume restores the saved limit", async () => {
  const first = fakeRuntime();
  await setContextLimit.call(first.runtime, { tokens: 16384 });
  const second = fakeRuntime();
  second.entries.push(...first.entries);
  await restoreContextLimit.call(second.runtime);
  assert.equal(getContextLimit.call(second.runtime), 16384);
});

test("the window is the smaller of the model's and the limit, and only the chat model is clamped", () => {
  assert.equal(effectiveContextWindow(32768, 8192), 8192);
  assert.equal(effectiveContextWindow(4096, 8192), 4096);
  assert.equal(effectiveContextWindow(undefined, 8192), 8192);
  assert.equal(effectiveContextWindow(32768, null), 32768);
  assert.equal(normalizeContextLimit(511), null);
  const model = { providerId: "local", modelId: "qwen", properties: { contextWindow: 32768 }, bind: () => model };
  const runtime = { taskContextLimit: 8192, getSessionModelSelection: () => ({ providerId: "local", modelId: "qwen" }) };
  const state = { model } as { model: typeof model };
  applyContextLimitForStep(runtime as never, state as never);
  assert.equal(state.model.properties.contextWindow, 8192);
  const other = { providerId: "cloud", modelId: "big", properties: { contextWindow: 200000 }, bind: () => other };
  const otherState = { model: other } as { model: typeof other };
  applyContextLimitForStep(runtime as never, otherState as never);
  assert.equal(otherState.model.properties.contextWindow, 200000);
});
