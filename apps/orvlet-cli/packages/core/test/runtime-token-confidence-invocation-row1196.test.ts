import assert from "node:assert/strict";
import test from "node:test";
import {
  getCurrentModelInvocationContext,
  ModelRetryBudget,
  runWithModelInvocationContext,
  type Model,
  type ModelInvocationContext,
  type ModelRequestAdmission,
  type TaskServiceTierSelection,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { createRuntimeModel } from "../src/runtime/methods/runtime-model.ts";

const selection = { providerId: "fixture", modelId: "fixture" } as const;

function fixture(
  enabled = false,
  inherited?: Model,
  taskType?: AgentRuntimeInternal["config"]["taskType"],
  sessionId = "confidence-task",
) {
  const seen: Array<{ kind: "generate" | "stream"; context: ModelInvocationContext }> = [];
  let binds = 0;
  const capture = (kind: "generate" | "stream") => {
    const context = getCurrentModelInvocationContext();
    assert.ok(context, "the actual runtime factory must supply the invocation context");
    seen.push({ kind, context });
  };
  const boundary = {
    ...selection,
    displayName: "Capturing model boundary",
    properties: {},
    optionSpecs: {},
    options: {},
    bind() {
      binds += 1;
      return this;
    },
    async generateText() {
      capture("generate");
      return { text: "captured" };
    },
    async *streamText() {
      await Promise.resolve();
      capture("stream");
      yield { type: "text-delta", text: "captured" };
    },
  } as unknown as Model;
  const admission: ModelRequestAdmission = {
    async acquire() {
      throw new Error("A capturing model does not acquire a provider request slot");
    },
  };
  const config = {
    taskType,
    taskRouting: { leadTurnsUsed: 0 } as NonNullable<AgentRuntimeInternal["config"]["taskRouting"]>,
    streamRules: { loopMonitor: { enabled, action: "flag" as const, threshold: 0.5 } },
    serviceTierSelection: "priority" as TaskServiceTierSelection,
    parentSessionId: (taskType ? "confidence-task" : undefined) as string | undefined,
    agentName: (taskType ? "reader" : undefined) as string | undefined,
    ephemeral: false,
  };
  const runtime = {
    sessionId,
    promptCacheGeneration: 0,
    sessionPersisted: true,
    config,
    modelRequestAdmission: admission,
    modelFactory: () => inherited ?? boundary,
  } as unknown as AgentRuntimeInternal;
  return {
    runtime,
    config,
    seen,
    admission,
    model: createRuntimeModel(runtime, { selection }),
    binds: () => binds,
  };
}

async function generate(model: Model): Promise<void> {
  await model.generateText({ messages: [] });
}

async function stream(model: Model): Promise<void> {
  for await (const _ of model.streamText({ messages: [] })) {
    // Iteration exercises the contracts' asynchronous invocation-context propagation.
  }
}

function confidenceFlags(f: ReturnType<typeof fixture>): Array<boolean | undefined> {
  return f.seen.map(({ context }) => context.requestTokenConfidence);
}

test("fresh factories keep confidence off by default and on when already enabled", async () => {
  const off = fixture();
  const on = fixture(true);
  await stream(off.model);
  await stream(on.model);
  assert.deepEqual(confidenceFlags(off), [undefined]);
  assert.deepEqual(confidenceFlags(on), [true]);
});

test("late disabled-to-enabled configuration reaches the next actual factory request", async () => {
  const f = fixture();
  await generate(f.model);
  f.config.streamRules.loopMonitor.enabled = true;
  await generate(f.model);
  assert.deepEqual(confidenceFlags(f), [undefined, true]);
});

test("late enabled-to-disabled configuration clears the next actual factory stream", async () => {
  const f = fixture(true);
  await stream(f.model);
  f.config.streamRules.loopMonitor.enabled = false;
  await stream(f.model);
  assert.deepEqual(confidenceFlags(f), [true, undefined]);
});

test("bound streams read current owning configuration after binding", async () => {
  const f = fixture();
  const bound = f.model.bind({});
  await stream(bound);
  f.config.streamRules.loopMonitor.enabled = true;
  await stream(bound);
  f.config.streamRules.loopMonitor.enabled = false;
  await generate(bound);
  assert.equal(f.binds(), 1);
  assert.deepEqual(confidenceFlags(f), [undefined, true, undefined]);
  assert.deepEqual(f.seen.map(({ kind }) => kind), ["stream", "stream", "generate"]);
});

test("confidence routing and loop-monitor eligibility remain combined with OR", async () => {
  const f = fixture();
  await generate(f.model);
  f.config.taskRouting = { leadTurnsUsed: 0, confidencePruning: { threshold: 0.5, maxRetries: 1 } };
  await stream(f.model);
  f.config.streamRules.loopMonitor.enabled = true;
  f.config.taskRouting = { leadTurnsUsed: 0 };
  await stream(f.model);
  f.config.streamRules.loopMonitor.enabled = false;
  f.config.taskRouting = { leadTurnsUsed: 0, confidenceHandoff: { model: selection, threshold: 0.5 } };
  await generate(f.model);
  f.config.taskRouting = { leadTurnsUsed: 0 };
  await stream(f.model);
  assert.deepEqual(confidenceFlags(f), [undefined, true, true, true, undefined]);
});

test("subagent, workflow and nested workflow sessions remain excluded", async () => {
  for (const taskType of ["subagent_child", "workflow_child", "nested_workflow_child"] as const) {
    const f = fixture(true, undefined, taskType);
    f.config.taskRouting = { leadTurnsUsed: 0, confidencePruning: { threshold: 0.5, maxRetries: 1 } };
    await generate(f.model);
    await stream(f.model.bind({}));
    assert.deepEqual(confidenceFlags(f), [undefined, undefined], taskType);
  }
});

test("inherited parent wrappers preserve each executing child's confidence and cache scopes", async () => {
  for (const taskType of ["subagent_child", "workflow_child", "nested_workflow_child"] as const) {
    const parent = fixture(true);
    const child = fixture(true, parent.model, taskType, `child-${taskType}`);
    child.config.parentSessionId = "confidence-task";
    child.config.agentName = "reader";
    child.config.serviceTierSelection = "inherit";
    child.runtime.sessionPersisted = false;
    await stream(child.model.bind({}));
    parent.config.streamRules.loopMonitor.enabled = false;
    await generate(child.model);
    assert.deepEqual(confidenceFlags(parent), [undefined, undefined], taskType);
    assert.equal(child.seen.length, 0, "calls reached the actual inherited capturing boundary");
    for (const { context } of parent.seen) {
      assert.equal(context.promptCacheScope, `child-${taskType}`);
      assert.equal(
        context.promptCacheFamilyScope,
        taskType === "subagent_child" ? "confidence-task\u0000subagent\u0000reader" : undefined,
      );
      assert.equal(context.cachePersistenceAllowed, false);
      assert.equal(context.requestServiceTierOverride, undefined);
    }
  }
});

test("owning off explicitly clears inherited confidence without a caller session scope", async () => {
  const f = fixture();
  await runWithModelInvocationContext({ requestTokenConfidence: true }, () => stream(f.model));
  assert.deepEqual(confidenceFlags(f), [undefined]);
  assert.ok(Object.hasOwn(f.seen[0]!.context, "requestTokenConfidence"));
});

test("an explicitly scoped caller keeps its own confidence and cache decisions", async () => {
  const parent = fixture(true);
  const caller = {
    promptCacheScope: "executing-child",
    promptCacheFamilyScope: "executing-family",
    requestTokenConfidence: false,
    cachePersistenceAllowed: false,
    requestServiceTierOverride: "flex" as const,
    modelRetryBudget: ModelRetryBudget.Single,
  };
  await runWithModelInvocationContext(caller, () => stream(parent.model.bind({})));
  const { context } = parent.seen[0]!;
  for (const key of Object.keys(caller) as Array<keyof typeof caller>) {
    assert.equal(context[key], caller[key], key);
  }
});

test("late confidence changes preserve retry, privacy, admission, cache and task tier owners", async () => {
  const f = fixture();
  f.config.parentSessionId = "parent-task";
  // Build this factory after its immutable privacy scope is configured.
  const model = createRuntimeModel(f.runtime, { selection });
  await runWithModelInvocationContext({ modelRetryBudget: ModelRetryBudget.Single }, () => stream(model));
  f.config.streamRules.loopMonitor.enabled = true;
  f.config.serviceTierSelection = "flex";
  f.runtime.sessionPersisted = false;
  await generate(model);
  f.config.streamRules.loopMonitor.enabled = false;
  f.config.serviceTierSelection = "inherit";
  f.runtime.sessionPersisted = true;
  await stream(model);
  assert.deepEqual(confidenceFlags(f), [undefined, true, undefined]);
  assert.deepEqual(f.seen.map(({ context }) => context.modelRetryBudget), [
    ModelRetryBudget.Single,
    ModelRetryBudget.Default,
    ModelRetryBudget.Default,
  ]);
  assert.deepEqual(f.seen.map(({ context }) => context.requestServiceTierOverride), ["priority", "flex", undefined]);
  assert.deepEqual(f.seen.map(({ context }) => context.cachePersistenceAllowed), [true, false, true]);
  const privacy = f.seen[0]!.context.privacyFilter;
  assert.equal(privacy?.sessionId, "confidence-task");
  assert.equal(privacy?.parentSessionId, "parent-task");
  assert.equal(typeof privacy?.report, "function");
  for (const { context } of f.seen) {
    assert.equal(context.promptCacheScope, "confidence-task");
    assert.equal(context.privacyFilter, privacy);
    assert.equal(context.modelRequestAdmission, f.admission);
  }
});
