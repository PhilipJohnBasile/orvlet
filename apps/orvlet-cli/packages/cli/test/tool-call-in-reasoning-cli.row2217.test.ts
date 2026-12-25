// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tool-call-in-reasoning-cli.row2217.test.ts
// Row 2217 (specs/orvlet-engine-server-hardening.md): the built CLI against a scripted engine-shaped model. A turn that ends with
// the typed finish reason tool_call_in_reasoning and no answer is never a silent stop: the run shows a retryable error naming the
// reason, and the next turn on the same session works.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { CLI_BUNDLE, createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

test("row 2217: a tool_call_in_reasoning turn is retried once by the built CLI, never a silent stop", { skip: !existsSync(CLI_BUNDLE) }, async () => {
  const steps = [
    { text: "", finishReason: "tool_call_in_reasoning", reasoning: "I should call Bash: <tool_call>{\"name\":\"Bash\"}</tool_call>" },
    { text: "Recovered answer." },
    { text: "Recovered answer." },
  ];
  const model = await startFakeModel(steps);
  const home = await createIsolatedHome(model.port);
  try {
    const run = await runCli(["exec", "--cwd", home.workspace, "--json", "Run the tests"], { env: home.env, cwd: home.workspace, timeoutMs: 120_000 });
    const events = run.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; payload?: Record<string, unknown> });
    const recovery = events.filter((event) => event.type === "streamRecovery.updated");
    assert.ok(recovery.some((event) => /reasoning/u.test(String(event.payload?.message ?? ""))), "the shown recovery message names the reasoning");
    assert.ok(recovery.some((event) => event.payload?.retryNumber === 1), "one automatic retry started");
    assert.equal(model.turnRequests.length, 2, "exactly one retry request");
    const completed = events.find((event) => event.type === "turn.completed");
    assert.equal(completed?.payload?.response, "Recovered answer.");
    if (process.env.ORVLET_TEST_OUT_DIR) {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${process.env.ORVLET_TEST_OUT_DIR}/events.json`, JSON.stringify(events.map((event) => ({ type: event.type, payload: event.type.startsWith("streamRecovery") ? { ...event.payload, attemptId: undefined, assistantMessageId: undefined, anchorId: undefined } : undefined })), null, 1));
    }
  } finally {
    await model.close();
    await home.cleanup();
  }
});
