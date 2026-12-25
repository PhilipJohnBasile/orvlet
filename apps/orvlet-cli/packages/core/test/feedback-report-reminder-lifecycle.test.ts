// specs/agent-drafted-feedback-report-v153-row-1383.md: real turn and approval lifetimes.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  InMemorySessionEventStore,
  SessionEventType,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type PermissionBrokerRequest,
  type SessionEvent,
  type SessionId,
} from "@orvlet/contracts";
import { APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";

const FEEDBACK = APP_CONTROL_TOOL_NAMES.draftFeedbackReport;
const PHRASE = "Several consecutive tool calls in this task failed.";
const OFFER = "Would you like me to prepare a local feedback report for your review?";
type Profile = "full" | "compact" | "minimal";
type Phase = "failures" | "no-tools" | "consent";

async function harness(t: TestContext, profile: Profile, hasHost: boolean, streaming: boolean) {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-feedback-lifecycle-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const requests: ModelRequest[] = [];
  const events: SessionEvent[] = [];
  const approvals: PermissionBrokerRequest[] = [];
  const operations: string[] = [];
  let phase: Phase = "failures";
  let step = 0;
  function respond(request: ModelRequest): ModelTextResult {
    requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
    const index = step++;
    const toolCalls =
      phase === "failures" && index < 3
        ? [
            {
              id: `read-${requests.length}`,
              name: "Read",
              input: { file_path: join(workspace, `absent-${index}.txt`) },
            },
          ]
        : phase === "consent" && index === 0
          ? [
              {
                id: `draft-${requests.length}`,
                name: FEEDBACK,
                input: {
                  title: "Read failures",
                  body: "Three project documents could not be read.",
                },
              },
            ]
          : undefined;
    return {
      text: toolCalls ? "" : phase === "failures" ? OFFER : "Fixture response completed.",
      finishReason: toolCalls ? "tool_calls" : "stop",
      usage: { inputTokens: 20, outputTokens: 5 },
      toolCalls,
    };
  }
  const model = {
    providerId: "fixture",
    modelId: "capture",
    options: {},
    promptProfile: profile,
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
    `lifecycle-${profile}-${hasHost}-${streaming}` as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: profile,
      modelSelection: { providerId: "fixture", modelId: "capture" },
      modelStreaming: streaming ? "on" : "off",
      streamingToolExecution: streaming ? "readOnly" : "off",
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
      permissionBroker: {
        requestPermission: async (request) => {
          assert.equal(phase, "consent", "no draft approval is requested before consent");
          approvals.push(request);
          return { decision: "allow", reason: "Explicit fixture approval" };
        },
      },
      ...(hasHost
        ? {
            appControlPort: {
              execute: async (input: { operation: { kind: string } }) => {
                assert.equal(phase, "consent");
                assert.equal(approvals.length, 1, "the normal approval precedes the Host call");
                operations.push(input.operation.kind);
                return { ok: true as const, message: "Draft preview opened." };
              },
            },
          }
        : {}),
    },
  );
  t.after(() => runtime.beginShutdown());
  return {
    requests,
    events,
    approvals,
    operations,
    async turn(next: Phase) {
      phase = next;
      step = 0;
      await runtime.executeTurn(
        next === "failures"
          ? "Inspect the three project documents."
          : next === "consent"
            ? "Yes, prepare the local feedback report for my review."
            : "Thanks; no further file reads are needed.",
      );
    },
  };
}

function presence(requests: ModelRequest[]) {
  return requests.map((request) => JSON.stringify(request.messages).includes(PHRASE));
}

for (const profile of ["full", "compact", "minimal"] as const) {
  for (const hasHost of [true, false]) {
    for (const streaming of [true, false]) {
      test(
        `turn-local reminder: ${profile}, Host=${hasHost}, streamed=${streaming}`,
        { timeout: 15_000 },
        async (t) => {
          const current = await harness(t, profile, hasHost, streaming);
          await current.turn("failures");
          await current.turn("failures");
          await current.turn("no-tools");
          const expected = hasHost && profile !== "minimal";
          assert.equal(current.requests.length, 9);
          assert.deepEqual(
            presence(current.requests),
            expected
              ? [false, false, false, true, false, false, false, true, false]
              : Array(9).fill(false),
          );
          assert.deepEqual(
            current.requests.map((request) =>
              request.tools?.some((tool) => tool.name === FEEDBACK),
            ),
            Array(9).fill(expected),
          );
          assert.equal(
            current.events.filter((event) => event.type === SessionEventType.ToolCallStarted)
              .length,
            6,
          );
          assert.equal(
            current.events.filter((event) => event.type === SessionEventType.ToolCallError).length,
            6,
          );
          assert.equal(current.approvals.length, 0);
          assert.equal(current.operations.length, 0);
          assert.doesNotMatch(JSON.stringify(current.requests), /executionStarted/u);
          if (expected)
            for (const index of [3, 7]) {
              const messages = current.requests[index].messages;
              const reminderIndex = messages.findIndex((message) =>
                JSON.stringify(message.content).includes(PHRASE),
              );
              assert.ok(reminderIndex > 0);
              assert.equal(messages[reminderIndex].role, "system");
              assert.equal(messages[reminderIndex - 1].role, "tool");
              assert.equal(JSON.stringify(messages).split(PHRASE).length - 1, 1);
              assert.match(
                JSON.stringify(messages[reminderIndex]),
                /Wait for their agreement before calling app_draft_feedback_report/u,
              );
            }
        },
      );
    }
  }
}

for (const profile of ["full", "compact"] as const) {
  for (const streaming of [true, false]) {
    test(
      `consent still uses normal approval after the reminder expires: ${profile}, streamed=${streaming}`,
      { timeout: 15_000 },
      async (t) => {
        const current = await harness(t, profile, true, streaming);
        await current.turn("failures");
        assert.equal(current.operations.length, 0);
        assert.equal(current.approvals.length, 0);
        await current.turn("consent");
        assert.deepEqual(presence(current.requests), [false, false, false, true, false, false]);
        assert.ok(JSON.stringify(current.requests[4].messages).includes(OFFER));
        assert.match(
          JSON.stringify(current.requests[4].messages),
          /Yes, prepare the local feedback report/u,
        );
        assert.equal(current.approvals.length, 1);
        assert.equal(current.approvals[0].toolName, FEEDBACK);
        assert.deepEqual(current.operations, ["draft_feedback_report"]);
      },
    );
  }
}
