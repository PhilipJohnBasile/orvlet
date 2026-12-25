// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/automatic-prompt-cache-eligibility-row-510.test.ts
// Persistent prompt-cache eligibility comes from the executing session's lifecycle, never its
// prompt-cache key or caller-provided invocation metadata.
import assert from "node:assert/strict";
import test from "node:test";
import {
  getCurrentModelInvocationContext,
  runWithModelInvocationContext,
  type Model,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { createRuntimeModel } from "../src/runtime/methods/runtime-model.ts";

function runtimeFor(persisted: () => boolean, seen: Array<boolean | undefined>, ephemeral = false) {
  const model = {
    providerId: "orvlet-engine",
    modelId: "mlx-local",
    displayName: "Orvlet Engine",
    properties: {},
    optionSpecs: {},
    options: {},
    async generateText() {
      const context = getCurrentModelInvocationContext() as Record<string, unknown> | undefined;
      seen.push(context?.cachePersistenceAllowed as boolean | undefined);
      return { text: "ok" };
    },
  } as unknown as Model;

  return {
    sessionId: "session-row-510",
    promptCacheGeneration: 0,
    config: {
      taskType: undefined,
      taskRouting: {},
      streamRules: {},
      parentSessionId: undefined,
      forkPrefix: undefined,
      ephemeral,
    },
    get sessionPersisted() {
      return persisted();
    },
    modelFactory: () => model,
  } as unknown as AgentRuntimeInternal;
}

async function call(runtime: AgentRuntimeInternal, callerEligibility?: boolean) {
  const model = createRuntimeModel(runtime, { selection: {} as never });
  const invoke = () => model.generateText({ messages: [] } as never);
  return callerEligibility === undefined
    ? invoke()
    : runWithModelInvocationContext({ cachePersistenceAllowed: callerEligibility }, invoke);
}

test("only a persisted durable runtime authorizes automatic prompt-cache persistence", async () => {
  const observed: Array<boolean | undefined> = [];
  let persisted = false;
  const runtime = runtimeFor(() => persisted, observed);

  // A newly created/deferred session cannot write a cache before persistence commits.
  await call(runtime);
  assert.deepEqual(observed, [false]);

  persisted = true;
  await call(runtime);
  assert.deepEqual(observed, [false, true], "the runtime reads the current lifecycle state for each request");
});

test("a temporary or deferred runtime cannot be opted in by caller-supplied invocation metadata", async () => {
  const observed: Array<boolean | undefined> = [];
  const runtime = runtimeFor(() => false, observed);

  await call(runtime, true);
  assert.deepEqual(observed, [false], "the runtime's authoritative lifecycle state overrides caller metadata");
});

test("an ephemeral session stays memory-only even if its session record is durable", async () => {
  const observed: Array<boolean | undefined> = [];
  const runtime = runtimeFor(() => true, observed, true);

  await call(runtime, true);
  assert.deepEqual(observed, [false], "temporary-chat lifecycle classification takes precedence over persistence");
});
