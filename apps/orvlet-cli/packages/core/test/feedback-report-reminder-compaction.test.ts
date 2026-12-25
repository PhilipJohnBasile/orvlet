// specs/agent-drafted-feedback-report-v153-row-1383.md: transient reminders across context rewrites.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CompactPhase,
  getCurrentModelInvocationContext,
  InMemorySessionEventStore,
  SessionEventType,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionEvent,
  type SessionId,
} from "@orvlet/contracts";
import { APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store.ts";
import {
  MessageHistoryImpl,
  systemReminderAttachmentEntry,
  type RuntimeMessageEntry,
} from "../src/agent/message-history.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import {
  applyPendingContextRewind,
  createContextRewindPort,
} from "../src/runtime/methods/context-rewind.ts";
import { microcompactIfNeeded } from "../src/runtime/methods/microcompact.ts";
import { filterTurnLocalRequestEntries } from "../src/runtime/methods/turn-output-token-continuation.ts";
import type { TurnRequestState } from "../src/runtime/methods/turn-loop-state.ts";

const PHRASE = "Several consecutive tool calls in this task failed.";
const FEEDBACK = APP_CONTROL_TOOL_NAMES.draftFeedbackReport;
const present = (value: unknown) => JSON.stringify(value).includes(PHRASE);

for (const [strategy, pressureStep] of [
  ["clear", 2],
  ["truncate", 2],
  ["summarize", 2],
  ["summarize", 3],
] as const) {
  const readCount = pressureStep + 1;
  for (const profile of ["full", "compact", "minimal"] as const) {
    for (const hasHost of [true, false]) {
      for (const streaming of [true, false]) {
        test(
          `${strategy} after ${readCount} Reads and restart: ${profile}, Host=${hasHost}, streamed=${streaming}`,
          { timeout: 20_000 },
          async (t) => {
            const temporary = await mkdtemp(join(tmpdir(), "orvlet-feedback-compact-"));
            const workspace = await realpath(temporary);
            const dbPath = join(workspace, "session.sqlite");
            let store = await SqliteSessionStore.openStartup({ dbPath });
            const sessionId = `compact-${strategy}-${profile}-${hasHost}-${streaming}` as SessionId;
            await store.createSession({
              id: sessionId,
              projectID: "fixture" as never,
              directory: workspace,
              slug: sessionId,
              title: "Feedback fixture",
              version: "test",
            });
            const requests: ModelRequest[] = [];
            const summaryRequests: ModelRequest[] = [];
            const events: SessionEvent[] = [];
            let step = 0;
            let failing = true;
            const respond = (request: ModelRequest): ModelTextResult => {
              const summary =
                getCurrentModelInvocationContext()?.modelCall?.operation === "context_compaction";
              (summary ? summaryRequests : requests).push(
                structuredClone({ messages: request.messages, tools: request.tools }),
              );
              if (summary)
                return {
                  text: "The user requested three project documents. Reads failed.",
                  finishReason: "stop",
                  usage: { inputTokens: 25, outputTokens: 10 },
                };
              const index = step++;
              const toolCalls =
                failing && index < readCount
                  ? [
                      {
                        id: `read-${index}`,
                        name: "Read",
                        input: { file_path: join(workspace, `absent-${index}.txt`) },
                      },
                    ]
                  : undefined;
              return {
                text: toolCalls ? "" : "Fixture response completed.",
                finishReason: toolCalls ? "tool_calls" : "stop",
                usage: {
                  inputTokens: failing && index === pressureStep ? 120_000 : 25,
                  outputTokens: 5,
                },
                toolCalls,
              };
            };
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
              optionSpecs: {
                maxOutputTokens: { max: 2048 },
                reasoningLevel: { values: ["default"] },
              },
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
                  yield {
                    type: "tool_input_delta",
                    id: toolCall.id,
                    delta: JSON.stringify(toolCall.input),
                  };
                  yield { type: "tool_input_end", id: toolCall.id };
                  yield { type: "tool_call", toolCall };
                }
                if (result.text) {
                  yield { type: "text_start", id: "response" };
                  yield { type: "text_delta", id: "response", text: result.text };
                  yield { type: "text_end", id: "response" };
                }
                yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
              },
            } as unknown as Model;
            const createRuntime = () =>
              new AgentRuntime(
                sessionId,
                {
                  mcp: { enabled: false },
                  compact: { strategy },
                  workingDirectory: workspace,
                  modelSelection: { providerId: "fixture", modelId: "capture" },
                  modelStreaming: streaming ? "on" : "off",
                  streamingToolExecution: streaming ? "readOnly" : "off",
                },
                {
                  eventStore: new InMemorySessionEventStore(),
                  sessionStore: store,
                  eventSink: {
                    onSessionEvent: async (event) => {
                      events.push(event);
                    },
                  },
                  modelFactory: () => model,
                  fileSystemPort: new NodeFileSystemAdapter(),
                  ...(hasHost
                    ? {
                        appControlPort: {
                          execute: async () => assert.fail("No consent was given"),
                        },
                      }
                    : {}),
                },
              );
            let runtime = createRuntime();
            t.after(async () => {
              runtime.beginShutdown();
              store.close();
              await rm(temporary, { recursive: true, force: true });
            });
            await runtime.executeTurn("Inspect the three project documents.");
            const expected = hasHost && profile !== "minimal";
            assert.deepEqual(
              requests.map((request) => present(request.messages)),
              pressureStep === 2
                ? [false, false, false, expected]
                : [false, false, false, expected, false],
            );
            assert.ok(
              events.some((event) => event.type === SessionEventType.CompactCompleted),
              "actual automatic compaction occurred",
            );
            assert.equal(summaryRequests.length, strategy === "summarize" ? 1 : 0);
            if (pressureStep === 3)
              assert.equal(
                present(summaryRequests[0].messages),
                expected,
                "active summary request includes the reminder from the summarized prefix",
              );
            assert.equal(
              events.filter((event) => event.type === SessionEventType.ToolCallStarted).length,
              readCount,
            );
            assert.equal(
              events.filter((event) => event.type === SessionEventType.ToolCallError).length,
              readCount,
            );
            assert.deepEqual(
              requests.map((request) => request.tools?.some((tool) => tool.name === FEEDBACK)),
              Array(readCount + 1).fill(expected),
            );
            assert.equal(
              events.filter((event) => event.type === SessionEventType.ModelRequest).length,
              requests.length + summaryRequests.length,
            );
            assert.equal(
              present(events.filter((event) => event.type === SessionEventType.ModelRequest)),
              false,
              "recorded normal and summary requests omit query-local guidance",
            );
            const persisted = await store.messages({ sessionID: sessionId });
            assert.ok(
              persisted.some((message) => message.parts.some((part) => part.type === "compaction")),
            );
            assert.equal(present(persisted), false);
            assert.equal(present(await store.sessionEntries({ sessionID: sessionId })), false);
            failing = false;
            await runtime.executeTurn("Thanks; no further file reads are needed.");
            assert.equal(
              present(requests[readCount + 1].messages),
              false,
              "in-memory canonical history excludes the reminder",
            );
            runtime.beginShutdown();
            store.close();
            store = await SqliteSessionStore.openStartup({ dbPath });
            runtime = createRuntime();
            await runtime.resumeFromStore();
            await runtime.executeTurn("Continue without reading more files.");
            assert.equal(requests.length, readCount + 3);
            assert.match(
              JSON.stringify(requests[readCount + 2].messages),
              /Fixture response completed/u,
            );
            assert.equal(
              present(requests[readCount + 2].messages),
              false,
              "reopened storage and resumed runtime exclude the reminder",
            );
            if (expected) {
              const messages = requests[3].messages;
              const reminder = messages.find((message) => present(message.content));
              assert.equal(reminder?.role, "system");
              assert.equal(JSON.stringify(messages).split(PHRASE).length - 1, 1);
              assert.match(
                JSON.stringify(reminder),
                /Wait for their agreement before calling app_draft_feedback_report/u,
              );
            }
          },
        );
      }
    }
  }
}

const reminder = () => systemReminderAttachmentEntry("feedback_report_offer", PHRASE);
const assistant = (id: string): RuntimeMessageEntry => ({
  message: { role: "assistant", content: "", toolCalls: [{ id, name: "Read", input: {} }] },
});
const result = (id: string): RuntimeMessageEntry => ({
  message: {
    role: "tool",
    toolCallId: id,
    toolName: "Read",
    content: "A long tool result. ".repeat(400),
  },
});

test("recordable classification excludes exactly the two request-only entry types", () => {
  const history = systemReminderAttachmentEntry("review_feedback", "Keep the user's review.");
  const user: RuntimeMessageEntry = { message: { role: "user", content: PHRASE } };
  const continuation: RuntimeMessageEntry = {
    message: { role: "user", content: "Resume" },
    queryScope: "output_token_continuation",
  };
  const recordable = [history, user];
  assert.equal(filterTurnLocalRequestEntries(recordable), recordable);
  assert.deepEqual(
    filterTurnLocalRequestEntries([history, reminder(), continuation, user]),
    recordable,
  );
});

test("microcompaction filters canonical entries while preserving active request guidance", async () => {
  const messageHistory = new MessageHistoryImpl();
  messageHistory.init("Fixture system prompt");
  const entries = [
    ...messageHistory.toRuntimeEntries(),
    { message: { role: "user" as const, content: "Inspect logs" } },
  ];
  for (let index = 0; index < 8; index++)
    entries.push(assistant(`read-${index}`), result(`read-${index}`));
  entries.push(reminder());
  const turnRequestState: TurnRequestState = { entries, outputTokenContinuationCount: 0 };
  const runtime = {
    config: { compact: { microcompact: { enabled: true, thresholdTokens: 1 } } },
    messageHistory,
    createEvent: (type: SessionEvent["type"], payload: unknown) => ({ type, payload }),
    appendEvent: async () => {},
  } as unknown as AgentRuntimeInternal;
  const events: SessionEvent[] = [];
  await microcompactIfNeeded.call(runtime, {} as never, events, undefined, {
    model: {
      properties: { contextWindow: 131072, supportsMidConversationSystem: true },
      optionSpecs: { maxOutputTokens: { max: 2048 } },
    } as Model,
    modelStepIndex: 1,
    phase: CompactPhase.PreRequest,
    turnRequestState,
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, SessionEventType.MicrocompactBoundary);
  assert.equal(present(turnRequestState.entries), true);
  assert.equal(present(messageHistory.toRuntimeEntries()), false);
});

test("context rewind filters a preserved-tail reminder from canonical history only", () => {
  const messageHistory = new MessageHistoryImpl();
  messageHistory.init("Fixture system prompt");
  const runtime = { messageHistory } as unknown as AgentRuntimeInternal;
  const port = createContextRewindPort(runtime);
  const checkpoint = port.checkpoint({ label: "Before exploration", toolCallId: "checkpoint" });
  assert.equal(
    port.requestRewind({
      checkpointId: checkpoint.checkpointId,
      toolCallId: "rewind",
      report: "Exploration completed.",
    }).accepted,
    true,
  );
  const turnRequestState: TurnRequestState = {
    entries: [
      ...messageHistory.toRuntimeEntries(),
      { message: { role: "user", content: "Inspect the task" } },
      assistant("checkpoint"),
      result("checkpoint"),
      assistant("explore"),
      result("explore"),
      assistant("rewind"),
      result("rewind"),
      reminder(),
    ],
    outputTokenContinuationCount: 0,
  };
  applyPendingContextRewind(runtime, turnRequestState);
  assert.equal(runtime.contextRewindState?.checkpoints.get(checkpoint.checkpointId)?.used, true);
  assert.equal(present(turnRequestState.entries), true);
  assert.equal(present(messageHistory.toRuntimeEntries()), false);
  assert.match(JSON.stringify(turnRequestState.entries), /context_rewind checkpoint/u);
});
