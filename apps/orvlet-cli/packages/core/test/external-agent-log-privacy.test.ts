// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/external-agent-log-privacy.test.ts
// specs/external-agents.md, "Privacy": a failed external-agent turn shows the agent's error (which
// can quote its stderr) to the user, but the log gets only the category, never the message.
import assert from "node:assert/strict";
import test from "node:test";
import {
  appendTurnOutcomeEvent,
  createTurnFailureError,
} from "../src/runtime/helpers/turn-errors.ts";

function fakeRuntime() {
  const logged: unknown[] = [];
  const appended: Array<{ payload: unknown }> = [];
  const runtime = {
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: { payload: unknown }) => {
      appended.push(event);
    },
    logger: { error: (...args: unknown[]) => logged.push(args) },
  };
  return { runtime, logged, appended };
}

const secretTail = "Error: token ghp_SECRET123 rejected";

for (const logCategoryOnly of [true, false]) {
  test(`turn failure log ${logCategoryOnly ? "keeps stderr out" : "is unchanged for other turns"}`, async () => {
    const { runtime, logged, appended } = fakeRuntime();
    const coreError = createTurnFailureError(
      new Error(`Claude Code stopped unexpectedly (exit code 1). Its last output: ${secretTail}`),
      undefined,
      "Turn execution failed",
    );
    await appendTurnOutcomeEvent(runtime as never, {
      coreError,
      events: [],
      durationMs: 1,
      turnPhase: "external_agent",
      traceContext: { traceId: "t" } as never,
      fallbackMessage: "Turn execution failed",
      logEvent: "turn.failed",
      logLabel: "External agent turn",
      ...(logCategoryOnly ? { logCategoryOnly: true } : {}),
    });
    const logText = JSON.stringify(logged, (_key, value: unknown) =>
      value instanceof Error ? { message: value.message, stack: value.stack, cause: String(value.cause) } : value,
    );
    assert.equal(logText.includes("ghp_SECRET123"), !logCategoryOnly);
    assert.ok(JSON.stringify(appended).includes("ghp_SECRET123"), "the user still sees the agent's error");
  });
}
