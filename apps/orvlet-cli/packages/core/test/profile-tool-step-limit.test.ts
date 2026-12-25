// specs/dots.md, "Bounded runs": a main-agent profile's `maxToolSteps` bounds a turn in the runtime.
// After that many model steps, one more step is offered no tools, tool calls it names anyway never
// run, and its text (or a fixed fallback) ends the turn.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  InMemorySessionEventStore,
  SessionEventType,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionEvent,
  type SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { buildToolStepLimitReminder } from "../src/runtime/methods/turn-loop.ts";
import {
  beginTurnToolStepBudget,
  takeToolStep,
  toolStepBudgetForChild,
} from "../src/runtime/tool-step-budget.ts";

const CHILD = "[[CHILD]]";
const FALLBACK = "This run reached its tool-step limit before writing a report. Nothing more was done.";

/** A model that calls Read on a new file every step; on a step without tools it does `lastStep`. */
async function harness(
  t: TestContext,
  options: {
    maxToolSteps?: number;
    streaming: boolean;
    lastStep: "tool" | "text" | "empty";
    readsBeforeReport?: number;
    /** The parent's first step starts a subagent that never stops reading. */
    subagent?: boolean;
  },
) {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-tool-step-limit-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  for (let index = 0; index < 12; index += 1) await writeFile(join(workspace, `note-${index}.md`), `note ${index}\n`);
  const requests: ModelRequest[] = [];
  const events: SessionEvent[] = [];
  const childRequests: boolean[] = [];
  const parentRequests: boolean[] = [];
  function respond(request: ModelRequest): ModelTextResult {
    requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
    const index = requests.length - 1;
    const offered = (request.tools?.length ?? 0) > 0;
    const read = { id: `read-${index}`, name: "Read", input: { file_path: join(workspace, `note-${index % 12}.md`), offset: 1, limit: index + 1 } };
    const serialized = JSON.stringify(request.messages);
    if (options.subagent && serialized.includes(CHILD) && !serialized.includes("Proactive research for Juniper.")) {
      childRequests.push(offered);
      if (offered) return { text: "", finishReason: "tool_calls", usage: { inputTokens: 20, outputTokens: 5 }, toolCalls: [read] };
      return { text: "Child report.", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 5 } };
    }
    if (options.subagent && offered && parentRequests.length === 0) {
      parentRequests.push(offered);
      return {
        text: "",
        finishReason: "tool_calls",
        usage: { inputTokens: 20, outputTokens: 5 },
        toolCalls: [{ id: "agent-0", name: "Agent", input: { description: "Read notes", prompt: `${CHILD} Read every note.`, subagent_type: "general-purpose" } }],
      };
    }
    if (options.subagent) parentRequests.push(offered);
    if (offered && index < (options.readsBeforeReport ?? Number.POSITIVE_INFINITY)) {
      return { text: "", finishReason: "tool_calls", usage: { inputTokens: 20, outputTokens: 5 }, toolCalls: [read] };
    }
    if (offered || options.lastStep === "text") {
      return { text: "Report: three notes read.", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 5 } };
    }
    if (options.lastStep === "empty") return { text: "", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 1 } };
    // A model that names a tool although none was offered.
    return { text: "", finishReason: "tool_calls", usage: { inputTokens: 20, outputTokens: 5 }, toolCalls: [read] };
  }
  const model = {
    providerId: "fixture",
    modelId: "capture",
    options: {},
    promptProfile: options.subagent ? "full" : "compact",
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
    async *streamText(request: ModelRequest) {
      const result = respond(request);
      for (const toolCall of result.toolCalls ?? []) {
        yield { type: "tool_input_start", id: toolCall.id, toolName: toolCall.name };
        yield { type: "tool_input_delta", id: toolCall.id, delta: JSON.stringify(toolCall.input) };
        yield { type: "tool_input_end", id: toolCall.id };
        yield { type: "tool_call", toolCall };
      }
      if (result.text) yield { type: "text_delta", text: result.text };
      yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
    },
  } as unknown as Model;
  const runtime = new AgentRuntime(
    `tool-step-limit-${options.lastStep}-${options.streaming}` as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: options.subagent ? "full" : "compact",
      modelSelection: { providerId: "fixture", modelId: "capture" },
      modelStreaming: options.streaming ? "on" : "off",
      streamingToolExecution: options.streaming ? "readOnly" : "off",
      mode: "full",
      ...(options.subagent ? { subagents: { enabled: true, maxTurns: 100 } } : {}),
      agentProfile: {
        id: "dot-research",
        name: "Juniper research",
        instructions: "",
        readOnly: true,
        ...(options.maxToolSteps ? { maxToolSteps: options.maxToolSteps } : {}),
      },
    },
    {
      eventStore: new InMemorySessionEventStore(),
      eventSink: {
        onSessionEvent: async (event) => {
          events.push(event);
        },
      },
      modelFactory: () => model,
      fileSystemPort: new NodeFileSystemAdapter(),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
    },
  );
  t.after(() => runtime.beginShutdown());
  return { requests, events, runtime, childRequests, parentRequests };
}

const started = (events: SessionEvent[]) => events.filter((event) => event.type === SessionEventType.ToolCallStarted).length;
const offeredTools = (requests: ModelRequest[]) => requests.map((request) => (request.tools?.length ?? 0) > 0);

for (const streaming of [false, true]) {
  test(`a looping research turn stops after maxToolSteps and reports without tools (streamed=${streaming})`, { timeout: 15_000 }, async (t) => {
    const current = await harness(t, { maxToolSteps: 3, streaming, lastStep: "text" });
    const result = await current.runtime.executeTurn("Proactive research for Juniper.");
    assert.deepEqual(offeredTools(current.requests), [true, true, true, false]);
    assert.equal(started(current.events), 3, "only the bounded steps ran tools");
    const last = JSON.stringify(current.requests.at(-1)!.messages);
    assert.ok(last.includes(buildToolStepLimitReminder(3)), "the last step is told to report");
    assert.equal(JSON.stringify(current.requests.slice(0, 3)).includes(buildToolStepLimitReminder(3)), false);
    assert.equal(result.response, "Report: three notes read.");
  });

  test(`tool calls named on the tool-free step never run; a fallback ends the turn (streamed=${streaming})`, { timeout: 15_000 }, async (t) => {
    const current = await harness(t, { maxToolSteps: 2, streaming, lastStep: "tool" });
    const result = await current.runtime.executeTurn("Proactive research for Juniper.");
    assert.equal(current.requests.length, 3, "no step after the tool-free one");
    assert.deepEqual(offeredTools(current.requests), [true, true, false]);
    assert.equal(started(current.events), 2, "the hallucinated call did not start");
    assert.equal(result.response, FALLBACK);
  });
}

test("an empty last step ends with the fixed fallback", { timeout: 15_000 }, async (t) => {
  const current = await harness(t, { maxToolSteps: 1, streaming: false, lastStep: "empty" });
  const result = await current.runtime.executeTurn("Proactive research for Juniper.");
  assert.deepEqual(offeredTools(current.requests), [true, false]);
  assert.equal(result.response, FALLBACK);
});

test("a turn that reports before the bound is unchanged", { timeout: 15_000 }, async (t) => {
  const current = await harness(t, { maxToolSteps: 5, streaming: false, lastStep: "text", readsBeforeReport: 2 });
  const result = await current.runtime.executeTurn("Proactive research for Juniper.");
  assert.deepEqual(offeredTools(current.requests), [true, true, true]);
  assert.equal(started(current.events), 2);
  assert.equal(result.response, "Report: three notes read.");
  assert.equal(JSON.stringify(current.requests).includes("tool steps. No tools are available now"), false);
});

test("without maxToolSteps a profile does not bound the turn", { timeout: 15_000 }, async (t) => {
  const current = await harness(t, { streaming: false, lastStep: "text", readsBeforeReport: 6 });
  await current.runtime.executeTurn("Proactive research for Juniper.");
  assert.equal(started(current.events), 6);
  assert.ok(offeredTools(current.requests).every(Boolean));
});

test("the bound applies again to the next turn", { timeout: 15_000 }, async (t) => {
  const current = await harness(t, { maxToolSteps: 2, streaming: false, lastStep: "text" });
  await current.runtime.executeTurn("Proactive research for Juniper.");
  const firstTurnRequests = current.requests.length;
  await current.runtime.executeTurn("Look again.");
  assert.deepEqual(offeredTools(current.requests.slice(firstTurnRequests)), [true, true, false]);
  assert.equal(started(current.events), 4);
});

test("a subagent shares the run's budget: parent and child together make at most maxToolSteps tool steps", { timeout: 30_000 }, async (t) => {
  const current = await harness(t, { maxToolSteps: 6, streaming: false, lastStep: "text", subagent: true });
  const result = await current.runtime.executeTurn("Proactive research for Juniper.");
  const childWithTools = current.childRequests.filter(Boolean).length;
  const parentWithTools = current.parentRequests.filter(Boolean).length;
  assert.ok(childWithTools > 0, `the subagent ran: ${JSON.stringify(current.requests[1]?.messages ?? []).slice(-800)}`);
  assert.equal(parentWithTools + childWithTools, 6, "one budget for the whole run");
  assert.equal(current.childRequests.at(-1), false, "the child ends with a tool-free step");
  assert.equal(current.parentRequests.at(-1), false, "the parent ends with a tool-free step");
  assert.equal(result.response, "Report: three notes read.");
});

test("the budget helpers: a root turn starts a fresh budget, a child shares its parent's", () => {
  const parent = { config: { agentProfile: { maxToolSteps: 2 } } };
  const first = beginTurnToolStepBudget(parent)!;
  assert.deepEqual(first, { limit: 2, used: 0 });
  assert.equal(toolStepBudgetForChild(parent), first);
  const child = { config: { agentProfile: { maxToolSteps: 2 }, toolStepBudget: toolStepBudgetForChild(parent) } };
  assert.equal(beginTurnToolStepBudget(child), first, "the child draws from the same object");
  assert.equal(takeToolStep(first), true);
  assert.equal(takeToolStep(beginTurnToolStepBudget(child)!), true);
  assert.equal(takeToolStep(first), false, "spent by parent and child together");
  const next = beginTurnToolStepBudget(parent)!;
  assert.notEqual(next, first, "a later root turn starts a new budget");
  assert.equal(beginTurnToolStepBudget({ config: {} }), undefined, "no bound without maxToolSteps");
});
