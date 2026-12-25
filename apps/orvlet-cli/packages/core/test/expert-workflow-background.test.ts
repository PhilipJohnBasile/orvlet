// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/expert-workflow-background.test.ts
// A background expert workflow run that fails while its store is also failing must not leave an
// unhandled rejection: the agent process treats one as fatal and would end every task in it.
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkflowStorePort } from "@orvlet/contracts";
import { ExpertWorkflowRuntime } from "../src/workflow/expert/runtime.ts";

test("a failed background run whose failure event cannot be saved does not reject unhandled", async () => {
  let snapshotWrites = 0;
  const store = {
    appendEvent: async (event: { type: string }) => {
      if (event.type !== "run_started") throw new Error("store is closed");
    },
    appendGraphRecord: async () => undefined,
    listRuns: async () => [],
    readEvents: async () => [],
    readLatestRun: async () => null,
    readRun: async () => null,
    writeArtifact: async () => ({ path: "/tmp/a", relativePath: "a" }),
    writeReport: async () => ({ path: "/tmp/r", relativePath: "r" }),
    writeSnapshot: async () => {
      snapshotWrites += 1;
      if (snapshotWrites > 2) throw new Error("store is closed");
    },
  } as unknown as WorkflowStorePort;
  const runtime = new ExpertWorkflowRuntime({
    agentRunner: (async () => {
      throw new Error("agent failed");
    }) as never,
    store,
  });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const started = await runtime.startBackground({ cwd: "/work", task: "Do the thing" });
    assert.equal(started.status, "running");
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});
