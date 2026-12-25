// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/shell-memory-limit-row1845.test.ts
// Row 1845 (specs/command-sandbox.md, "Shell memory limit"): the policy reaches the execution
// request and a stopped command explains itself in the transcript.
import assert from "node:assert/strict";
import test from "node:test";
import type { CommandSandboxState } from "@orvlet/shared/command-sandbox";
import { commandSandboxPolicySchema } from "@orvlet/shared/command-sandbox";
import { memoryFor } from "../src/tool/handlers/bash-command-sandbox.ts";
import { interpretBashReturnCode } from "../src/tool/handlers/bash-semantics.ts";
import { buildBackgroundTaskSummary } from "../src/tool/executor/background-tracker-status.ts";

const state = (policy: Record<string, unknown>) =>
  ({ policy: { mode: "full-access", network: "on", autoApprove: false, ...policy }, source: "project", enforcement: "none", enforced: false }) as CommandSandboxState;

test("the memory cap is opt-in and reaches the execution request", () => {
  assert.equal(memoryFor(state({})), undefined);
  assert.deepEqual(memoryFor(state({ memoryLimitMb: 4096 })), { limitMb: 4096 });
  assert.deepEqual(memoryFor(state({ reapIdleShells: true })), { reapIdleBackground: true });
  assert.deepEqual(memoryFor(state({ memoryLimitMb: 2048, reapIdleShells: true })), { limitMb: 2048, reapIdleBackground: true });
  const base = { mode: "full-access", network: "on", autoApprove: false };
  assert.equal(commandSandboxPolicySchema.safeParse({ ...base, memoryLimitMb: 4096 }).success, true);
  assert.equal(commandSandboxPolicySchema.safeParse({ ...base, memoryLimitMb: 16 }).success, false);
});

test("a command stopped for memory says so in its result and a reaped background shell in its notification", () => {
  const message = "Command stopped: its processes used 900 MB of memory, over the 512 MB limit set in Settings > Command sandbox.";
  assert.equal(interpretBashReturnCode("make", { status: "failed", exitCode: 143, error: { type: "memory_limit", message } }), message);
  const notice = "Background command stopped: it had written no output for 5 minutes and this Mac is low on memory.";
  assert.equal(
    buildBackgroundTaskSummary({ command: "npm run watch", status: "killed", notice }),
    `Background command "npm run watch" was stopped. ${notice}`,
  );
  assert.equal(buildBackgroundTaskSummary({ command: "npm test", status: "killed" }), 'Background command "npm test" was stopped');
});

import { executor, withLayout } from "./support-perms2-harness.ts";

test("the Bash tool sends the memory cap and the masked credential files of the policy to the execution port", async () => {
  await withLayout(async (layout) => {
    const run = executor(layout, {
      mode: "yolo",
      policy: { memoryLimitMb: 2048, reapIdleShells: true, maskedFiles: [{ path: "/tmp/creds", spans: ["x"] }] },
    });
    await run.run("Bash", { command: "echo hi" });
    assert.deepEqual(run.commands, ["echo hi"]);
    const commandRequest = (requests: typeof run.executionRequests) =>
      requests.find((candidate) => candidate.command.mode === "shell" && candidate.command.command === "echo hi")!;
    const request = commandRequest(run.executionRequests);
    assert.deepEqual(request.memory, { limitMb: 2048, reapIdleBackground: true });
    assert.deepEqual(request.sandbox?.maskedFiles, [{ path: "/tmp/creds", spans: ["x"] }]);
    const plain = executor(layout, { mode: "yolo" });
    await plain.run("Bash", { command: "echo hi" });
    assert.equal(commandRequest(plain.executionRequests).memory, undefined);
  });
});
