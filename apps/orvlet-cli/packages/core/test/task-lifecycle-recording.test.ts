// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/task-lifecycle-recording.test.ts
// specs/local-task-event-archive.md: a real runtime reports one start and one outcome per task turn
// (completed, failed), nothing for a compaction turn or a temporary chat, and never prompt text,
// tool arguments or error messages.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  InMemorySessionEventStore,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { setProcessTaskLifecycleSink, type TaskLifecycleFact } from "../src/runtime/methods/task-lifecycle-recording.ts";

const PROMPT = "Read /Users/alex/private/notes.txt and keep the key sk-proj-ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210";
const FAILURE = "provider exploded with secret detail /Users/alex/secret";

async function harness(t: TestContext, options: { ephemeral?: boolean } = {}) {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-task-lifecycle-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  let mode: "tool" | "fail" | "plain" = "plain";
  let step = 0;
  function respond(_request: ModelRequest): ModelTextResult {
    const index = step++;
    if (mode === "fail") throw new Error(FAILURE);
    const toolCalls =
      mode === "tool" && index === 0
        ? [{ id: `read-${index}`, name: "Read", input: { file_path: join(workspace, "absent.txt") } }]
        : undefined;
    return {
      text: toolCalls ? "" : "Done.",
      finishReason: toolCalls ? "tool_calls" : "stop",
      usage: { inputTokens: 10, outputTokens: 2 },
      toolCalls,
    };
  }
  const model = {
    providerId: "fixture",
    modelId: "capture",
    options: {},
    properties: {
      contextWindow: 131072,
      supportsToolCall: true,
      supportsMidConversationSystem: true,
      inputFormat: { supportsImage: false },
      outputFormat: {},
    },
    optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: ["default"] } },
    bind() {
      return this;
    },
    async generateText(request: ModelRequest) {
      return respond(request);
    },
  } as unknown as Model;
  const runtime = new AgentRuntime(
    `task-lifecycle-${options.ephemeral ? "temporary" : "saved"}` as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      modelSelection: { providerId: "fixture", modelId: "capture" },
      modelStreaming: "off",
      streamingToolExecution: "off",
      ...(options.ephemeral ? { ephemeral: true } : {}),
    },
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: () => model,
      fileSystemPort: new NodeFileSystemAdapter(),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
    },
  );
  t.after(() => runtime.beginShutdown());
  return {
    runtime,
    async turn(next: typeof mode) {
      mode = next;
      step = 0;
      await runtime.executeTurn(PROMPT).catch(() => undefined);
    },
  };
}

function collect(t: TestContext): TaskLifecycleFact[] {
  const facts: TaskLifecycleFact[] = [];
  const previous = setProcessTaskLifecycleSink((fact) => facts.push(fact));
  t.after(() => setProcessTaskLifecycleSink(previous));
  return facts;
}

test("task turns report one start and one outcome each, with counts and categories only", { timeout: 20_000 }, async (t) => {
  const facts = collect(t);
  const current = await harness(t);
  await current.turn("tool");
  await current.turn("fail");
  assert.deepEqual(facts.map((fact) => fact.kind), ["started", "completed", "started", "failed"]);
  const [start, completed, secondStart, failed] = facts as [TaskLifecycleFact, TaskLifecycleFact, TaskLifecycleFact, TaskLifecycleFact];
  assert.equal(start.turnId, completed.turnId);
  assert.notEqual(start.turnId, secondStart.turnId);
  assert.equal(start.runner, "agent");
  assert.ok(completed.at >= start.at);
  assert.equal(completed.durationMs, completed.at - start.at);
  assert.equal(completed.toolCallCount, 1);
  assert.deepEqual(completed.toolNames, ["Read"]);
  assert.equal(completed.modelId, "capture");
  assert.equal(failed.kind, "failed");
  assert.match(failed.errorCategory ?? "", /^[A-Za-z0-9_.:-]+$/);
  const text = JSON.stringify(facts);
  for (const forbidden of ["/Users/alex", "sk-proj", "notes.txt", "exploded", "absent.txt"]) assert.equal(text.includes(forbidden), false, forbidden);
});

test("a compaction turn is not a task event and a temporary chat reports nothing", { timeout: 20_000 }, async (t) => {
  const facts = collect(t);
  const saved = await harness(t);
  await saved.turn("plain");
  const before = facts.length;
  // `/compact` runs the compaction turn (its own TurnStarted/TurnComplete), not a task turn.
  await saved.runtime.executeTurn("/compact").catch(() => undefined);
  assert.equal(facts.length, before, "compaction adds no task event");
  const temporary = await harness(t, { ephemeral: true });
  await temporary.turn("plain");
  assert.equal(facts.length, before, "a temporary chat adds no task event");
});

test("without a sink nothing is kept", { timeout: 20_000 }, async (t) => {
  const previous = setProcessTaskLifecycleSink(null);
  t.after(() => setProcessTaskLifecycleSink(previous));
  const current = await harness(t);
  await current.turn("plain");
  const facts = collect(t);
  await current.turn("plain");
  assert.deepEqual(facts.map((fact) => fact.kind), ["started", "completed"]);
});
