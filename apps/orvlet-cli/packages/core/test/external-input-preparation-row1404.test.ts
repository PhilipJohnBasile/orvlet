// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/external-input-preparation-row1404.test.ts
// specs/acp.md "External content": each guard in prepareTurnUserInput is pinned separately, so a
// mutation that removes any one of them (hook origin, session references, plugin references,
// composer context, title) fails here. User input in the same shape keeps every expansion.
import assert from "node:assert/strict";
import test from "node:test";
import { prepareTurnUserInput } from "../src/runtime/methods/turn-command-input.ts";

const INPUT = "Look at #sess_probe123 and [the plugin](plugin://fixture-plugin) and @diff please";

async function prepare(inputPresentation?: string) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const attachments: string[] = [];
  const record = (name: string, value?: unknown) => async (...args: unknown[]) => { calls.push({ name, args }); return value; };
  const runtime = {
    config: { taskType: "interactive" },
    workingDirectory: "/tmp/fixture",
    sessionId: "s",
    messageHistory: {
      addAttachment: (source: string) => { attachments.push(source); },
      addEntries: () => {}, addUser: () => {}, borrowReadOnlyRuntimeEntries: () => [],
    },
    runUserPromptSubmitHooks: record("hooks", { additionalContexts: [] }),
    injectHookAdditionalContextIntoMessageHistory: () => {},
    persistPendingModelChangeTimeline: async () => {},
    persistUserPrompt: async () => {},
    injectPluginReferenceReminderFromTurn: record("pluginReferences"),
    injectComposerContextFromTurn: record("composerContext"),
    now: () => new Date(),
    sessionTitleGenerationAttempted: false,
    turnNumber: 0,
  };
  const frame = { submissionIntent: undefined, shouldRetryTitleGenerationAfterTurn: undefined as boolean | undefined };
  const context = {
    input: INPUT, displayInput: INPUT, attachments: [], privateShellMessage: false,
    options: inputPresentation ? { inputPresentation } : {},
    turnId: "t", traceId: "trace", turnStartedAtMs: 0, targetRunInputID: undefined, events: [],
    turnTraceContext: { traceId: "trace", turnId: "t", sessionId: "s" },
    turnAbortSignal: new AbortController().signal,
    startTurnPhase: () => 0, completeTurnPhase: () => {},
  };
  await prepareTurnUserInput.call(runtime as never, context as never, frame as never, undefined, "msg_1" as never);
  return { calls, attachments, frame };
}

test("outside content: hooks see external_content and no reference or composer expansion runs", async () => {
  for (const presentation of ["external_content"]) {
    const { calls, attachments, frame } = await prepare(presentation);
    assert.deepEqual(calls.filter((call) => call.name === "hooks").map((call) => call.args[4]), ["external_content"], "hook prompt origin");
    assert.deepEqual(attachments, [], "no referenced-session reminder");
    assert.equal(calls.some((call) => call.name === "pluginReferences"), false, "no plugin reference reminder");
    assert.equal(calls.some((call) => call.name === "composerContext"), false, "no composer context");
    assert.equal(frame.shouldRetryTitleGenerationAfterTurn, false, "outside text never names the task");
  }
});

test("user input keeps hooks with user origin and every expansion", async () => {
  const { calls, attachments, frame } = await prepare();
  assert.deepEqual(calls.filter((call) => call.name === "hooks").map((call) => call.args[4]), ["user"]);
  assert.deepEqual(attachments, ["referenced_session_context"]);
  assert.equal(calls.some((call) => call.name === "pluginReferences"), true);
  assert.equal(calls.some((call) => call.name === "composerContext"), true);
  assert.equal(frame.shouldRetryTitleGenerationAfterTurn, true);
});
