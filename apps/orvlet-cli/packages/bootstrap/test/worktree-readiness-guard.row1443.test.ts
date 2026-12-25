import assert from "node:assert/strict";
import test from "node:test";
import type { GitWorktreeReadiness } from "@orvlet/shared";
import type { SendInputOptions } from "../src/app/types.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../src/orvlet-protocol-v4/commands/types.js";
import { startPromptTurn, V4WorkspaceSetupNotReadyError } from "../src/orvlet-protocol-v4/commands/prompt-turn.js";

const readiness: GitWorktreeReadiness = { version: 1, generation: "fixture", ownerId: "fixture-host", phase: "setup", reason: "running", runId: "fixture-run", updatedAt: "2026-10-03T00:00:00.000Z" };
function fixture(unavailable = false) {
  const queued: Array<{ input: string; options: unknown }> = [];
  let modelChecks = 0;
  let inputStarts = 0;
  let watches = 0;
  const host = {
    getWorkspaceSetupReadiness: async () => { if (unavailable) throw new Error("Fixture Host readiness is unavailable"); return readiness; },
    ensureModelReady: async () => { modelChecks++; },
    watchWorkspaceSetup: () => { watches++; },
  } as unknown as V4CommandCoreHost;
  const record = { workspace: { workspacePath: "/fixture/worktree" }, app: {
    sessionId: "fixture-session",
    enqueueDeferredInput: async (input: string, options: unknown) => { queued.push({ input, options }); return { kind: "queued", queueItemId: "queue_fixture-command" }; },
    sendInput: async () => { inputStarts++; throw new Error("The not-ready gate must stop before Core input"); },
  } } as unknown as V4SessionRecordView;
  const intent = { sourceCommandId: "fixture-command", sourceClientId: "fixture-client", queueItemId: "queue_fixture-command", requestedDelivery: "startNow" } as unknown as NonNullable<SendInputOptions["intent"]>;
  const params = { content: "Keep this original input", inputId: "fixture-command", intent };
  return { host, record, params, queued, counts: () => ({ modelChecks, inputStarts, watches }) };
}

test("an execution-specific model is safely refused when setup cannot preserve that context", async () => {
  const f = fixture();
  const modelExecution = { selectionScope: "execution", selection: { providerId: "fixture-provider", modelId: "execution-choice" } } as unknown as NonNullable<SendInputOptions["modelExecution"]>;
  await assert.rejects(startPromptTurn(f.host, f.record, { ...f.params, modelExecution }), (error: unknown) => {
    assert.ok(error instanceof V4WorkspaceSetupNotReadyError);
    assert.match(error.message, /execution-specific model input was not started/u);
    assert.equal(error.turnStartUncertain, false);
    return true;
  });
  assert.equal(f.queued.length, 0, "never queue an input that would later switch model context");
  assert.deepEqual(f.counts(), { modelChecks: 0, inputStarts: 0, watches: 0 });
});

test("an unavailable owning Host keeps ordinary accepted input and full intent in the existing queue", async () => {
  const f = fixture(true);
  const held = await startPromptTurn(f.host, f.record, f.params);
  assert.equal(held.admission.kind, "queued");
  assert.equal(f.queued.length, 1);
  assert.equal(f.queued[0]?.input, f.params.content);
  const options = f.queued[0]?.options as { inputId: string; queryId: string; intent: unknown };
  assert.equal(options.inputId, "fixture-command");
  assert.equal(options.queryId, "fixture-command");
  assert.equal(options.intent, f.params.intent);
  assert.deepEqual(f.counts(), { modelChecks: 0, inputStarts: 0, watches: 1 });
});
