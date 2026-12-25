// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/guide-prompt-hooks-row1404.test.ts
// specs/hooks.md and specs/acp.md "External content": a guide joining a running turn runs the
// UserPromptSubmit hooks with its typed origin, a blocking hook refuses it before it is queued, and
// a turn that ended while the hook ran is never joined. Coordinator and notification guides are not
// prompts and skip the hooks. Each guard has its own assertion so removing it fails here.
import assert from "node:assert/strict";
import test from "node:test";
import { steerTurn } from "../src/runtime/methods/steering.ts";

function runtime(options: { block?: boolean; endTurnDuringHook?: boolean } = {}) {
  const hooks: Array<{ prompt: unknown; origin: unknown }> = [];
  const rejections: string[] = [];
  const traceContext = { traceId: "trace", turnId: "turn_1", sessionId: "s" };
  const activeTurn = { turnId: "turn_1", steerable: true, pendingInputs: [] as unknown[], traceContext, kind: "prompt" };
  const stub: Record<string, unknown> = {
    sessionId: "s",
    activeTurn,
    rootTraceContext: traceContext,
    createPendingInputId: () => `pending_${activeTurn.pendingInputs.length + 1}`,
    appendEvent: async () => {},
    runUserPromptSubmitHooks: async (prompt: unknown, _attachments: unknown, _trace: unknown, _signal: unknown, origin: unknown) => {
      hooks.push({ prompt, origin });
      if (options.endTurnDuringHook) stub.activeTurn = undefined;
      return { additionalContexts: [], ...(options.block ? { preventContinuation: true } : {}) };
    },
    rejectTurnSteer: async (reason: string) => { rejections.push(reason); return { kind: "rejected", reason }; },
  };
  return { stub, hooks, rejections, activeTurn };
}

test("an outside-content guide runs the hooks as external_content and is queued", async () => {
  const { stub, hooks, rejections, activeTurn } = runtime();
  const result = await steerTurn.call(stub as never, { input: "OUTSIDE note", inputPresentation: "external_content_steer" } as never);
  assert.equal(result.kind, "queued");
  assert.deepEqual(hooks, [{ prompt: "OUTSIDE note", origin: "external_content" }]);
  assert.deepEqual(rejections, []);
  assert.equal(activeTurn.pendingInputs.length, 1);
});

test("a user guide runs the hooks as user", async () => {
  const { stub, hooks } = runtime();
  await steerTurn.call(stub as never, { input: "User guide", inputPresentation: "user_steer" } as never);
  assert.deepEqual(hooks.map((hook) => hook.origin), ["user"]);
});

test("coordinator and notification guides skip the prompt hooks", async () => {
  for (const inputPresentation of ["coordinator_steer", "task_notification_steer", "subagent_reply_steer", undefined]) {
    const { stub, hooks } = runtime();
    await steerTurn.call(stub as never, { input: "Internal", ...(inputPresentation ? { inputPresentation } : {}) } as never);
    assert.deepEqual(hooks, [], String(inputPresentation));
  }
});

test("a blocking hook refuses the guide before it is queued", async () => {
  const { stub, rejections, activeTurn } = runtime({ block: true });
  const result = await steerTurn.call(stub as never, { input: "BLOCKME", inputPresentation: "external_content_steer" } as never);
  assert.equal(result.kind, "rejected");
  assert.deepEqual(rejections, ["blocked_by_hook"]);
  assert.equal(activeTurn.pendingInputs.length, 0);
});

test("a turn that ended while the hook ran is never joined", async () => {
  const { stub, rejections, activeTurn } = runtime({ endTurnDuringHook: true });
  const result = await steerTurn.call(stub as never, { input: "Late", inputPresentation: "external_content_steer" } as never);
  assert.equal(result.kind, "rejected");
  assert.deepEqual(rejections, ["no_active_turn"]);
  assert.equal(activeTurn.pendingInputs.length, 0);
});
