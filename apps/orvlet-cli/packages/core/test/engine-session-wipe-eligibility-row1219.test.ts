// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/engine-session-wipe-eligibility-row1219.test.ts
// specs/orvlet-engine-cache-and-reasoning.md "Session wipe": only a temporary (ephemeral) runtime marks
// its requests so the adapter may remember the engine endpoint for the end-of-chat wipe. A caller
// cannot opt an ordinary session in.
import assert from "node:assert/strict";
import test from "node:test";
import { getCurrentModelInvocationContext, runWithModelInvocationContext, type Model } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { createRuntimeModel } from "../src/runtime/methods/runtime-model.ts";

function runtimeFor(ephemeral: boolean, seen: Array<unknown>) {
  const model = {
    providerId: "orvlet-engine",
    modelId: "mlx-local",
    displayName: "Orvlet Engine",
    properties: {},
    optionSpecs: {},
    options: {},
    async generateText() {
      seen.push((getCurrentModelInvocationContext() as Record<string, unknown> | undefined)?.engineSessionWipeEligible);
      return { text: "ok" };
    },
  } as unknown as Model;
  return {
    sessionId: "session-row-1219",
    promptCacheGeneration: 0,
    config: { taskType: undefined, taskRouting: {}, streamRules: {}, parentSessionId: undefined, forkPrefix: undefined, ephemeral },
    sessionPersisted: true,
    modelFactory: () => model,
  } as unknown as AgentRuntimeInternal;
}

async function call(runtime: AgentRuntimeInternal, caller?: boolean) {
  const model = createRuntimeModel(runtime, { selection: {} as never });
  const invoke = () => model.generateText({ messages: [] } as never);
  return caller === undefined ? invoke() : runWithModelInvocationContext({ engineSessionWipeEligible: caller }, invoke);
}

test("a temporary runtime marks its requests and an ordinary one does not", async () => {
  const seen: unknown[] = [];
  await call(runtimeFor(true, seen));
  await call(runtimeFor(false, seen));
  assert.deepEqual(seen, [true, undefined]);
});

test("caller metadata cannot mark an ordinary session's requests", async () => {
  const seen: unknown[] = [];
  await call(runtimeFor(false, seen), true);
  assert.deepEqual(seen, [undefined]);
});
