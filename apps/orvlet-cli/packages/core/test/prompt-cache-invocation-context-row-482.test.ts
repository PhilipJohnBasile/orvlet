// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/prompt-cache-invocation-context-row-482.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  getCurrentModelInvocationContext,
  type Model,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { inheritSubagentEphemeralState } from "../src/runtime/methods/subagent.ts";
import { createRuntimeModel } from "../src/runtime/methods/runtime-model.ts";

function modelFor(observed: Array<boolean | undefined>): Model {
  return {
    providerId: "orvlet-engine",
    modelId: "mlx-local",
    displayName: "Orvlet Engine",
    properties: {},
    optionSpecs: {},
    options: {},
    async generateText() {
      observed.push(getCurrentModelInvocationContext()?.cachePersistenceAllowed);
      return { text: "ok" };
    },
  } as unknown as Model;
}

function runtimeFor(input: {
  readonly ephemeral?: boolean;
  readonly persisted: boolean;
  readonly modelFactory: () => Model;
}): AgentRuntimeInternal {
  return {
    sessionId: "session-row-482",
    promptCacheGeneration: 0,
    config: {
      taskType: undefined,
      taskRouting: {},
      streamRules: {},
      ephemeral: input.ephemeral,
      parentSessionId: undefined,
      agentName: undefined,
      forkPrefix: undefined,
    },
    sessionPersisted: input.persisted,
    modelFactory: input.modelFactory,
  } as unknown as AgentRuntimeInternal;
}

function create(runtime: AgentRuntimeInternal): Model {
  return createRuntimeModel(runtime, { selection: {} as never });
}

async function call(model: Model): Promise<void> {
  await model.generateText({ messages: [] } as never);
}

test("an ephemeral parent passes temporary classification to its child runtime", async () => {
  assert.equal(inheritSubagentEphemeralState(true), true);

  const observed: Array<boolean | undefined> = [];
  const parentModel = create(
    runtimeFor({ ephemeral: true, persisted: true, modelFactory: () => modelFor(observed) }),
  );
  const childModel = create(
    runtimeFor({
      ephemeral: inheritSubagentEphemeralState(true),
      persisted: true,
      modelFactory: () => parentModel,
    }),
  );

  await call(childModel);
  assert.deepEqual(observed, [false], "a temporary child stays ineligible even after session persistence");
});

test("an inherited model wrapper keeps eligibility scoped to the child session", async () => {
  assert.equal(inheritSubagentEphemeralState(false), false);
  assert.equal(inheritSubagentEphemeralState(undefined), false);

  const observed: Array<boolean | undefined> = [];
  const parentModel = create(
    runtimeFor({ persisted: false, modelFactory: () => modelFor(observed) }),
  );
  const childModel = create(
    runtimeFor({ persisted: true, modelFactory: () => parentModel }),
  );

  await call(childModel);
  assert.deepEqual(observed, [true], "the draft parent cannot replace the child's persisted runtime state");
});

test("a persisted parent cannot widen cache eligibility for an ephemeral child", async () => {
  const observed: Array<boolean | undefined> = [];
  const parentModel = create(
    runtimeFor({ persisted: true, modelFactory: () => modelFor(observed) }),
  );
  const childModel = create(
    runtimeFor({ ephemeral: true, persisted: true, modelFactory: () => parentModel }),
  );

  await call(childModel);
  assert.deepEqual(observed, [false], "ephemeral child state wins over the durable parent's permission");
});
