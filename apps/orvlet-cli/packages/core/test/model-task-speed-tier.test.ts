// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/model-task-speed-tier.test.ts
// specs/session-fast-mode.md: the owning runtime supplies priority only for tasks with fast mode on.
import assert from "node:assert/strict";
import test from "node:test";
import {
  getCurrentModelInvocationContext,
  runWithModelInvocationContext,
  type Model,
  type TaskServiceTierSelection,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { createRuntimeModel } from "../src/runtime/methods/runtime-model.ts";

const selection = { providerId: "provider-a", modelId: "model-a" } as const;

function runtimeFor(
  choice: TaskServiceTierSelection | boolean | undefined,
  seen: Array<string | undefined>,
  inheritedModel?: Model,
) {
  const model = {
    providerId: selection.providerId,
    modelId: selection.modelId,
    displayName: "Fixture model",
    properties: {},
    optionSpecs: {},
    options: {},
    async generateText() {
      const context = getCurrentModelInvocationContext() as Record<string, unknown> | undefined;
      seen.push(context?.requestServiceTierOverride as string | undefined);
      return { text: "ok" };
    },
  } as unknown as Model;

  return {
    sessionId: "session-task-tier",
    promptCacheGeneration: 0,
    config: {
      ...(typeof choice === "boolean" ? { fastMode: choice } : {}),
      ...(typeof choice === "string" ? { serviceTierSelection: choice } : {}),
      ephemeral: false,
      taskType: undefined,
      taskRouting: {},
      streamRules: {},
      parentSessionId: undefined,
      forkPrefix: undefined,
    },
    isSessionPersisted: () => true,
    getSessionModelSelection: () => selection,
    sessionPersisted: true,
    modelFactory: () => inheritedModel ?? model,
  } as unknown as AgentRuntimeInternal;
}

test("each explicit task tier sets its request override for each model call", async () => {
  for (const tier of ["priority", "default", "flex"] as const) {
    const observed: Array<string | undefined> = [];
    const model = createRuntimeModel(runtimeFor(tier, observed), { selection });

    await model.generateText({ messages: [] } as never);

    assert.deepEqual(observed, [tier]);
  }
});

test("the legacy fast-mode alias maps to priority", async () => {
  const observed: Array<string | undefined> = [];
  const model = createRuntimeModel(runtimeFor(true, observed), { selection });

  await model.generateText({ messages: [] } as never);

  assert.deepEqual(observed, ["priority"]);
});

test("inherit, legacy fast-mode off, and an absent choice leave the context unset", async () => {
  const observed: Array<string | undefined> = [];
  const off = createRuntimeModel(runtimeFor("inherit", observed), { selection });
  const legacyOff = createRuntimeModel(runtimeFor(false, observed), { selection });
  const absent = createRuntimeModel(runtimeFor(undefined, observed), { selection });

  await off.generateText({ messages: [] } as never);
  await legacyOff.generateText({ messages: [] } as never);
  await absent.generateText({ messages: [] } as never);

  assert.deepEqual(observed, [undefined, undefined, undefined]);
});

test("nested runtimes preserve the child fast-mode choice over its parent", async () => {
  const observed: Array<string | undefined> = [];
  const fastParent = createRuntimeModel(runtimeFor(true, observed), { selection });
  const childFastOff = createRuntimeModel(runtimeFor(false, observed, fastParent), { selection });
  const regularParent = createRuntimeModel(runtimeFor(false, observed), { selection });
  const childFastOn = createRuntimeModel(runtimeFor(true, observed, regularParent), { selection });

  await childFastOff.generateText({ messages: [] } as never);
  await childFastOn.generateText({ messages: [] } as never);

  assert.deepEqual(observed, [undefined, "priority"]);
});

test("a parent service tier remains a fallback only when nested context omits it", async () => {
  const observed: Array<string | undefined> = [];
  const fastParent = createRuntimeModel(runtimeFor(true, observed), { selection });

  await runWithModelInvocationContext({ promptCacheScope: "child-without-service-tier" }, () =>
    fastParent.generateText({ messages: [] } as never),
  );

  assert.deepEqual(observed, ["priority"]);
});
