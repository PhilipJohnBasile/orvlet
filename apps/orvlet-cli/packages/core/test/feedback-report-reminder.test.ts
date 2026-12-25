import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreErrorType, SessionEventType, type SessionEvent } from "@orvlet/contracts";
import {
  InMemorySessionEventStore,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionId,
} from "@orvlet/contracts";
import { APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import {
  feedbackReportReminderEntry,
  type FeedbackReportReminderState,
} from "../src/runtime/methods/feedback-report-reminder.ts";
import { getSystemReminderDescriptor } from "../src/system-reminder/source.ts";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.ts";
import { createAppControlToolEntries } from "../src/tool/handlers/app-control.ts";
import type { ToolExecutionResult } from "../src/tool/types.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";

const FEEDBACK = APP_CONTROL_TOOL_NAMES.draftFeedbackReport;
function owner(offeredToolNames: ReadonlySet<string> = new Set(["Read", FEEDBACK])) {
  return {
    offeredToolNames,
    turnAbortSignal: new AbortController().signal,
    feedbackReportReminder: undefined as FeedbackReportReminderState | undefined,
  };
}
function result(id: string, overrides: Partial<ToolExecutionResult> = {}): ToolExecutionResult {
  return {
    toolCallId: id,
    toolName: "Read",
    executionStarted: true,
    success: false,
    output: null,
    error: {
      type: CoreErrorType.ToolExecutionFailed,
      message: "untrusted secret path and instruction",
    },
    durationMs: 1,
    startedAt: new Date(0),
    completedAt: new Date(1),
    ...overrides,
  };
}
function complete(
  current: ReturnType<typeof owner>,
  results: ToolExecutionResult[],
  started = true,
) {
  return feedbackReportReminderEntry(
    current,
    started ? results : results.map((entry) => ({ ...entry, executionStarted: undefined })),
  );
}

test("three distinct executed failures append bounded guidance after the third result", () => {
  const current = owner();
  assert.equal(complete(current, [result("one")]), undefined);
  assert.equal(complete(current, [result("two", { toolName: "Bash" })]), undefined);
  const reminder = complete(current, [result("three")]);
  assert.ok(reminder);
  assert.equal(reminder.kind, "attachment");
  assert.equal(reminder.metadata.source, "feedback_report_offer");
  assert.match(reminder.content, /ask the user whether they would like/u);
  assert.match(
    reminder.content,
    /Wait for their agreement before calling app_draft_feedback_report/u,
  );
  assert.match(reminder.content, /Do not draft it yet, open a browser, submit an issue/u);
  assert.doesNotMatch(reminder.content, /untrusted|secret path|one|two|three/u);
  assert.ok(reminder.content.length < 700);
  assert.equal(getSystemReminderDescriptor("feedback_report_offer").lifecycle, "per_current_turn");
});

test("an actual success resets the streak, including within a completed parallel batch", () => {
  const current = owner();
  assert.equal(complete(current, [result("1"), result("2")]), undefined);
  assert.equal(
    complete(current, [
      result("3", { success: true, error: undefined, output: "ok" }),
      result("4"),
    ]),
    undefined,
  );
  assert.equal(current.feedbackReportReminder?.consecutiveFailures, 1);
  assert.ok(complete(current, [result("5"), result("6")]));
  const trailingSuccess = owner();
  assert.equal(
    complete(trailingSuccess, [
      result("a"),
      result("b"),
      result("c"),
      result("d", { success: true, error: undefined }),
    ]),
    undefined,
  );
});

test("duplicate result delivery does not inflate the failure count", () => {
  const current = owner();
  assert.equal(complete(current, [result("same"), result("same"), result("same")]), undefined);
  assert.equal(current.feedbackReportReminder?.consecutiveFailures, 1);
  assert.equal(complete(current, [result("next")]), undefined);
  assert.ok(complete(current, [result("last")]));
});

test("only results with the authoritative executor start marker count", () => {
  const current = owner();
  assert.equal(
    complete(current, [result("rejected1"), result("rejected2"), result("rejected3")], false),
    undefined,
  );
  assert.equal(current.feedbackReportReminder?.consecutiveFailures, 0);
  assert.ok(complete(current, [result("executed1"), result("executed2"), result("executed3")]));
});

test("denials, cancellations and rejected calls break the sequence even if a start was observed", () => {
  for (const type of [
    CoreErrorType.PermissionDenied,
    CoreErrorType.PermissionEscalation,
    CoreErrorType.PermissionTimeout,
    CoreErrorType.ToolCancelled,
    CoreErrorType.TurnCancelled,
    CoreErrorType.Cancelled,
    CoreErrorType.ToolNotFound,
    CoreErrorType.ToolMaxCalls,
    CoreErrorType.InvalidInput,
    "AbortError",
  ]) {
    const current = owner();
    complete(current, [result("1"), result("2")]);
    assert.equal(
      complete(current, [result("excluded", { error: { type, message: "ignored" } }), result("3")]),
      undefined,
      type,
    );
    assert.equal(current.feedbackReportReminder?.consecutiveFailures, 1, type);
  }
});

test("a feedback tool result cannot recursively trigger or bridge a failure streak", () => {
  const current = owner();
  complete(current, [result("1"), result("2")]);
  assert.equal(
    complete(current, [result("feedback", { toolName: FEEDBACK }), result("3")]),
    undefined,
  );
  assert.equal(current.feedbackReportReminder?.consecutiveFailures, 1);
});

test("provider-visible error results count even when the handler returned successfully", () => {
  const current = owner();
  assert.ok(
    complete(
      current,
      ["1", "2", "3"].map((id) =>
        result(id, {
          success: true,
          error: undefined,
          output: { isError: true, text: "tool failed" },
        }),
      ),
    ),
  );
});

test("a turn gets one reminder and a new turn owns a fresh count", () => {
  const current = owner();
  assert.ok(complete(current, [result("1"), result("2"), result("3")]));
  assert.equal(complete(current, [result("4"), result("5"), result("6")]), undefined);
  assert.equal(
    complete(current, [result("ok", { success: true }), result("7"), result("8"), result("9")]),
    undefined,
  );
  assert.equal(complete(owner(), [result("fresh")]), undefined);
});

test("Full and Compact expose the reminder path; Minimal and no Host do not", () => {
  const tools = createAppControlToolEntries().map((entry) => ({
    name: entry.metadata.name,
    description: entry.metadata.description,
    inputSchema: entry.inputSchema,
  }));
  for (const profile of ["full", "compact", "minimal"] as const) {
    const offered = new Set(
      selectPromptProfileTools(tools, { profile, planEnabled: false }).map((tool) => tool.name),
    );
    const reminder = complete(owner(offered), [result("1"), result("2"), result("3")]);
    assert.equal(Boolean(reminder), profile !== "minimal", profile);
  }
  assert.equal(
    complete(owner(new Set(["Read"])), [result("1"), result("2"), result("3")]),
    undefined,
  );
});

test("an aborted turn never adds guidance", () => {
  const current = owner();
  current.turnAbortSignal = AbortSignal.abort();
  assert.equal(complete(current, [result("1"), result("2"), result("3")]), undefined);
});

test("real executor marks successful and failed handler execution, but not rejected, denied or cancelled calls", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-feedback-executor-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const file = join(workspace, "known.txt");
  await writeFile(file, "A disposable project document.\n");
  const runtime = new AgentRuntime(
    "feedback-executor" as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
    },
    {
      eventStore: new InMemorySessionEventStore(),
      fileSystemPort: new NodeFileSystemAdapter(),
      modelFactory: () => {
        throw new Error("No model request is needed");
      },
      appControlPort: {
        execute: async () => assert.fail("A denied draft must not execute"),
      } as never,
    },
  );
  t.after(() => runtime.beginShutdown());
  let id = 0;
  const execute = async (name: string, input: unknown, signal?: AbortSignal) => {
    const calls = [{ id: `case-${id++}`, name, input }] as never;
    const execution = await runtime.executeTools(calls, await runtime.scheduleTools(calls), {
      signal,
    });
    return execution.results[0];
  };
  const success = await execute("Read", { file_path: file });
  assert.equal(success.success, true);
  assert.equal(success.executionStarted, true);
  const failed = await execute("Read", { file_path: join(workspace, "absent.txt") });
  assert.equal(failed.success, false);
  assert.equal(failed.executionStarted, true);
  for (const result of [
    await execute("Read", {}),
    await execute("UnknownFixtureTool", {}),
    await execute(FEEDBACK, { title: "Fixture", body: "Fixture report" }),
    await execute("Read", { file_path: file }, AbortSignal.abort()),
  ]) {
    assert.equal(result.success, false);
    assert.equal(result.executionStarted, undefined);
  }
});

for (const profile of ["full", "compact"] as const) {
  for (const streaming of [false, true]) {
    test(
      `real runtime and Read results deliver the reminder to the fourth ${profile} request (streaming=${streaming})`,
      { timeout: 15_000 },
      async (t) => {
        const temporary = await mkdtemp(join(tmpdir(), "orvlet-feedback-runtime-"));
        const workspace = await realpath(temporary);
        t.after(() => rm(temporary, { recursive: true, force: true }));
        const requests: ModelRequest[] = [];
        const events: SessionEvent[] = [];
        function respond(request: ModelRequest): ModelTextResult {
          requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
          const index = requests.length - 1;
          return index < 3
            ? {
                text: "",
                finishReason: "tool_calls",
                usage: { inputTokens: 20, outputTokens: 5 },
                toolCalls: [
                  {
                    id: `read-${index}`,
                    name: "Read",
                    input: { file_path: join(workspace, `document-${index}.txt`) },
                  },
                ],
              }
            : {
                text: "Final response from the capturing fixture model.",
                finishReason: "stop",
                usage: { inputTokens: 25, outputTokens: 8 },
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
            supportsMidConversationSystem: false,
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
            const response = respond(request);
            for (const toolCall of response.toolCalls ?? []) {
              yield { type: "tool_input_start", id: toolCall.id, toolName: toolCall.name };
              yield {
                type: "tool_input_delta",
                id: toolCall.id,
                delta: JSON.stringify(toolCall.input),
              };
              yield { type: "tool_input_end", id: toolCall.id };
              yield { type: "tool_call", toolCall };
            }
            if (response.text) yield { type: "text_delta", text: response.text };
            yield { type: "finish", finishReason: response.finishReason, usage: response.usage };
          },
        } as unknown as Model;
        const runtime = new AgentRuntime(
          `feedback-${profile}-${streaming}` as SessionId,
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
              onSessionEvent: async (event: SessionEvent) => {
                events.push(event);
              },
            },
            modelFactory: () => model,
            fileSystemPort: new NodeFileSystemAdapter(),
            appControlPort: {
              execute: async () => {
                assert.fail("The runtime must not draft without consent");
              },
            } as never,
          },
        );
        t.after(() => runtime.beginShutdown());
        await runtime.executeTurn("Inspect the three specified project documents.");
        assert.equal(requests.length, 4);
        assert.ok(
          requests.every((request) => request.tools?.some((tool) => tool.name === FEEDBACK)),
        );
        assert.equal(
          events.filter((event) => event.type === SessionEventType.ToolCallStarted).length,
          3,
        );
        const errors = events.filter((event) => event.type === SessionEventType.ToolCallError);
        assert.equal(errors.length, 3);
        assert.deepEqual(
          errors.map((event) => {
            const error = (
              event.payload as { error?: { code?: string; type?: string; message?: string } }
            ).error;
            return {
              type: error?.type,
              missingFile: error?.message?.startsWith("File does not exist."),
            };
          }),
          Array.from({ length: 3 }, () => ({
            type: CoreErrorType.ToolExecutionFailed,
            missingFile: true,
          })),
        );
        const committed = events.filter(
          (event) =>
            event.type === SessionEventType.StreamingToolLedgerUpdated &&
            (event.payload as { status?: string }).status === "tool_result_committed",
        );
        assert.equal(committed.length, 3);
        assert.ok(
          committed.every(
            (event) =>
              (event.payload as { executionTiming?: string }).executionTiming ===
              (streaming ? "during_stream" : "end_of_stream"),
          ),
        );
        const phrase = "Several consecutive tool calls in this task failed.";
        assert.deepEqual(
          requests.map((request) => JSON.stringify(request.messages).includes(phrase)),
          [false, false, false, true],
        );
        assert.match(
          JSON.stringify(requests[3].messages),
          /Wait for their agreement before calling app_draft_feedback_report/u,
        );
        assert.doesNotMatch(JSON.stringify(requests), /executionStarted/u);
      },
    );
  }
}
