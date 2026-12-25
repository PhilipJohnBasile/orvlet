// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/fast-mode.test.ts
// Session fast mode (specs/session-fast-mode.md): it is off by default, persists per task,
// restores before use, isolates sessions, and leaves the active choice unchanged on write failure.
import assert from "node:assert/strict";
import test from "node:test";
import {
  getFastMode,
  getTaskServiceTier,
  parseFastModeEntryData,
  parseTaskServiceTierEntryData,
  restoreFastMode,
  SESSION_ENTRY_FAST_MODE,
  SESSION_ENTRY_TASK_SERVICE_TIER,
  setTaskServiceTierSelection,
  setFastModeSelection,
} from "../src/runtime/fast-mode.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";

interface Entry {
  id: string;
  type: string;
  data: unknown;
}

function fakeRuntime(options: {
  sessionId?: string;
  fastMode?: boolean;
  entries?: Entry[];
  failRead?: boolean;
  failWrite?: boolean;
  noStore?: boolean;
  sessionPersisted?: boolean;
  noAtomicSessionCreate?: boolean;
} = {}) {
  const entries = options.entries ?? [];
  const initialEntries: Entry[] = [];
  const runtime = {
    sessionId: options.sessionId ?? "sess_fast_mode",
    config: { taskType: "interactive", fastMode: options.fastMode } as Record<string, unknown>,
    sessionPersisted: options.sessionPersisted ?? true,
    sessionStore: options.noStore
      ? undefined
      : {
          ...(options.noAtomicSessionCreate
            ? {}
            : {
                createSessionWithEntries: async (input: { entries: Entry[] }) => {
                  initialEntries.push(...input.entries);
                },
              }),
          saveSessionEntry: async (entry: Entry) => {
            if (options.failWrite) throw new Error("store unavailable");
            const index = entries.findIndex((existing) => existing.id === entry.id);
            if (index >= 0) entries[index] = entry;
            else entries.push(entry);
          },
          sessionEntries: async (query: { type: string }) => {
            if (options.failRead) throw new Error("store unavailable");
            return entries.filter((entry) => entry.type === query.type);
          },
        },
    logger: { warn: () => undefined },
  };
  return { runtime: runtime as unknown as AgentRuntimeInternal & typeof runtime, entries, initialEntries };
}

test("the task service tier defaults to inherit and both stored formats are validated", () => {
  const fresh = fakeRuntime();
  assert.deepEqual(getFastMode(fresh.runtime), { enabled: false });
  assert.equal(getTaskServiceTier(fresh.runtime), "inherit");
  assert.equal(parseTaskServiceTierEntryData({ selection: "flex" }), "flex");
  assert.equal(parseTaskServiceTierEntryData({ selection: "economy" }), undefined);
  assert.equal(parseTaskServiceTierEntryData(null), undefined);
  assert.equal(parseFastModeEntryData({ enabled: true }), true);
  assert.equal(parseFastModeEntryData({ enabled: false }), false);
  assert.equal(parseFastModeEntryData({ enabled: "true" }), undefined);
  assert.equal(parseFastModeEntryData(null), undefined);
});

test("task tier persists, changes only its runtime, and treats the same value as a no-op", async () => {
  const alpha = fakeRuntime({ sessionId: "session-alpha" });
  const beta = fakeRuntime({ sessionId: "session-beta" });
  assert.deepEqual(await setTaskServiceTierSelection(alpha.runtime, "flex"), {
    status: "applied",
    selection: "flex",
    changed: true,
  });
  assert.deepEqual(alpha.entries.map(({ type, data }) => [type, data]), [
    [SESSION_ENTRY_TASK_SERVICE_TIER, { selection: "flex" }],
  ]);
  assert.equal(getTaskServiceTier(alpha.runtime), "flex");
  assert.deepEqual(getFastMode(alpha.runtime), { enabled: false });
  assert.deepEqual(getFastMode(beta.runtime), { enabled: false });
  assert.deepEqual(await setTaskServiceTierSelection(alpha.runtime, "flex"), {
    status: "applied",
    selection: "flex",
    changed: false,
  });
  assert.equal(alpha.entries.length, 1);
});

test("a draft stages its tier for atomic first-input persistence", async () => {
  const draft = fakeRuntime({ sessionId: "session-draft", sessionPersisted: false });

  assert.deepEqual(await setTaskServiceTierSelection(draft.runtime, "flex"), {
    status: "applied",
    selection: "flex",
    changed: true,
  });
  assert.equal(getTaskServiceTier(draft.runtime), "flex");
  assert.deepEqual(draft.entries, [], "staging does not write a child row before the session exists");
  assert.deepEqual(draft.initialEntries, [], "the storage transaction is owned by first-input promotion");
});

test("a draft cannot stage a tier if its store cannot atomically create the session and entry", async () => {
  const draft = fakeRuntime({
    sessionId: "session-draft-no-atomic-store",
    sessionPersisted: false,
    noAtomicSessionCreate: true,
  });

  assert.deepEqual(await setTaskServiceTierSelection(draft.runtime, "priority"), { status: "unavailable" });
  assert.equal(getTaskServiceTier(draft.runtime), "inherit");
  assert.deepEqual(draft.entries, []);
});

test("resume prefers the last new choice, translates legacy booleans, and defaults to inherit", async () => {
  const currentTier = fakeRuntime({
    fastMode: true,
    entries: [
      { id: "session:runtime:fast_mode", type: SESSION_ENTRY_FAST_MODE, data: { enabled: true } },
      {
        id: "session:runtime:task_service_tier",
        type: SESSION_ENTRY_TASK_SERVICE_TIER,
        data: { selection: "default" },
      },
    ],
  });
  await restoreFastMode(currentTier.runtime);
  assert.equal(getTaskServiceTier(currentTier.runtime), "default");
  assert.deepEqual(getFastMode(currentTier.runtime), { enabled: false });

  const resumed = fakeRuntime({
    entries: [{ id: "session:runtime:fast_mode", type: SESSION_ENTRY_FAST_MODE, data: { enabled: true } }],
  });
  await restoreFastMode(resumed.runtime);
  assert.deepEqual(getFastMode(resumed.runtime), { enabled: true });
  assert.equal(getTaskServiceTier(resumed.runtime), "priority");

  const legacyOff = fakeRuntime({
    fastMode: true,
    entries: [{ id: "session:runtime:fast_mode", type: SESSION_ENTRY_FAST_MODE, data: { enabled: false } }],
  });
  await restoreFastMode(legacyOff.runtime);
  assert.equal(getTaskServiceTier(legacyOff.runtime), "inherit");

  const malformed = fakeRuntime({
    fastMode: true,
    entries: [{ id: "session:runtime:fast_mode", type: SESSION_ENTRY_FAST_MODE, data: { enabled: "yes" } }],
  });
  await restoreFastMode(malformed.runtime);
  assert.deepEqual(getFastMode(malformed.runtime), { enabled: false });
  assert.equal(getTaskServiceTier(malformed.runtime), "inherit");

  const unreadable = fakeRuntime({ fastMode: true, failRead: true });
  await restoreFastMode(unreadable.runtime);
  assert.deepEqual(getFastMode(unreadable.runtime), { enabled: false });
  assert.equal(getTaskServiceTier(unreadable.runtime), "inherit");
});

test("a failed or unavailable persistence write leaves the active tier unchanged", async () => {
  const failed = fakeRuntime({ failWrite: true });
  await assert.rejects(setTaskServiceTierSelection(failed.runtime, "priority"), /store unavailable/);
  assert.deepEqual(getFastMode(failed.runtime), { enabled: false });
  assert.equal(getTaskServiceTier(failed.runtime), "inherit");

  const unavailable = fakeRuntime({ noStore: true });
  assert.deepEqual(await setTaskServiceTierSelection(unavailable.runtime, "priority"), { status: "unavailable" });
  assert.deepEqual(getFastMode(unavailable.runtime), { enabled: false });
  assert.equal(getTaskServiceTier(unavailable.runtime), "inherit");

  const legacyAlias = fakeRuntime();
  assert.deepEqual(await setFastModeSelection(legacyAlias.runtime, true), {
    status: "applied",
    enabled: true,
    changed: true,
  });
  assert.equal(getTaskServiceTier(legacyAlias.runtime), "priority");
});
