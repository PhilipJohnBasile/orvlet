// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/imported-session-model.test.ts
// specs/task-bundles.md: an imported task starts with the window's default model. Resuming the new
// session restores the model from the session store, which has no saved choice yet, so the requested
// model must be applied again after the resume.
import assert from "node:assert/strict";
import test from "node:test";
import { persistImportedHistoryAndResume } from "../src/orvlet-protocol/server-operations.ts";

function fakeImport() {
  const calls: string[] = [];
  const saved: Array<{ role: string; modelSelection?: unknown; modelId?: unknown }> = [];
  let model = "fixture/gpt-5";
  let thoughtLevel = "default";
  const app = {
    getModel: () => model,
    listThoughtLevels: () => ["default", "high"],
    setThoughtLevel: async (value: string) => {
      calls.push(`setThoughtLevel ${value}`);
      thoughtLevel = value;
    },
    getMode: () => "build",
    setModel: async (value: string) => {
      calls.push(`setModel ${value}`);
      model = value;
    },
    // Like the real resume: the model comes from the stored choice, and an import has none yet.
    resume: async () => {
      calls.push("resume");
      model = "";
      thoughtLevel = "";
    },
  };
  const record = {
    app,
    stateRevision: 0,
    workspace: { workspacePath: "/tmp/project", workspaceKey: "/tmp/project" },
    traceContext: { traceId: "trace-1" },
  };
  const sessionStore = {
    createSession: async () => {
      calls.push("createSession");
    },
    messages: async () => [],
    removeMessage: async () => undefined,
    saveMessage: async (message: { role: string; modelSelection?: unknown; modelId?: unknown }) => {
      saved.push(message);
    },
    savePart: async () => undefined,
  };
  const context = { deps: { sessionStore, version: "0.0.0" }, logger: undefined, sessions: new Map() };
  return { app, record, context, calls, saved, currentModel: () => model, currentThoughtLevel: () => thoughtLevel };
}

const createParams = {
  workspace: { workspacePath: "/tmp/project", workspaceKey: "/tmp/project" },
  persistence: "immediate",
  importedHistory: {
    source: "taskBundle",
    title: "Imported",
    createdAt: 1000,
    updatedAt: 1003,
    messages: [
      { role: "user", content: "hello", timestamp: 1001 },
      { role: "assistant", content: "hi", timestamp: 1002 },
    ],
  },
};

test("the requested model and thought level are applied again after the imported session resumes", async () => {
  const fake = fakeImport();
  await persistImportedHistoryAndResume({
    context: fake.context as never,
    record: fake.record as never,
    sessionId: "task-import-1" as never,
    createParams: createParams as never,
    initialModel: { providerId: "fixture", modelId: "gpt-5" } as never,
    initialThoughtLevel: "default",
  });
  assert.deepEqual(fake.calls, ["createSession", "resume", "setModel fixture/gpt-5", "setThoughtLevel default"]);
  assert.equal(fake.currentModel(), "fixture/gpt-5");
  assert.equal(fake.currentThoughtLevel(), "default");
  assert.equal(fake.record.stateRevision, 2);
  // The imported messages carry the model the session was created with.
  assert.deepEqual(fake.saved[0]?.modelSelection, { providerId: "fixture", modelId: "gpt-5" });
});

test("an unsupported thought level is skipped, and without a model nothing is set", async () => {
  const unsupported = fakeImport();
  await persistImportedHistoryAndResume({
    context: unsupported.context as never,
    record: unsupported.record as never,
    sessionId: "task-import-3" as never,
    createParams: createParams as never,
    initialModel: { providerId: "fixture", modelId: "gpt-5" } as never,
    initialThoughtLevel: "extreme",
  });
  assert.deepEqual(unsupported.calls, ["createSession", "resume", "setModel fixture/gpt-5"]);

  const fake = fakeImport();
  await persistImportedHistoryAndResume({
    context: fake.context as never,
    record: fake.record as never,
    sessionId: "task-import-2" as never,
    createParams: createParams as never,
  });
  assert.deepEqual(fake.calls, ["createSession", "resume"]);
  assert.equal(fake.record.stateRevision, 1);
});
