// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/subagent-resume.row2404.test.ts
// specs/subagent-delegation-controls.md, "Resuming a subagent" (row 2404): a background subagent that
// failed or was stopped is resumed from its stored transcript by SendMessage; the resumed run starts from
// the store (not from scratch), and the parent is told it was resumed, both when the resume starts and in
// the completion notice.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionEvent, SessionId, TraceContext } from "@orvlet/contracts";
import { createExploreSubagentPort } from "../src/subagent/runner.ts";

const trace = { traceId: "trace_resume", spanId: "span_resume" } as unknown as TraceContext;
const sessionId = "sess_parent" as SessionId;

for (const ending of ["fails", "is stopped"] as const) {
  test(`a background subagent that ${ending} is resumed from its transcript and the parent is told`, async () => {
    const outputRootDir = await mkdtemp(join(tmpdir(), "orvlet-resume-"));
    const notifications: string[] = [];
    const events: SessionEvent[] = [];
    const runs: Array<{ prompt: string; resumeFromStore: boolean | undefined }> = [];
    let holdFirst: () => void = () => undefined;
    const port = createExploreSubagentPort({
      outputRootDir,
      createAgentId: () => "agent_resume",
      emitParentEvent: async (event) => {
        events.push(event);
      },
      enqueueParentTaskNotification: (notification) => {
        notifications.push(notification.text);
        return undefined;
      },
      runExploreAgent: async (request, runOptions) => {
        runs.push({ prompt: request.prompt, resumeFromStore: request.resumeFromStore });
        await request.onSessionReady?.();
        if (runs.length === 1) {
          if (ending === "fails") throw new Error("model failed");
          // Stays running until the user stops it.
          await new Promise<void>((resolve) => {
            holdFirst = resolve;
            runOptions?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          throw new Error("stopped");
        }
        return { response: "finished after the resume", traceId: trace.traceId, events: [] };
      },
    });
    try {
      await port.start!({
        sessionId,
        parentToolCallId: "call_parent",
        agentType: "general-purpose",
        description: "Background work",
        prompt: "Do the work",
        workingDirectory: outputRootDir,
        workspaceRoot: outputRootDir,
        trace,
      });
      const settled = async (status: string) => {
        const deadline = Date.now() + 10_000;
        while ((await port.getTask!("agent_resume"))?.status !== status && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return port.getTask!("agent_resume");
      };
      if (ending === "is stopped") {
        await settled("running");
        await port.stopTask!("agent_resume");
        assert.equal((await settled("killed"))?.status, "killed", "a stopped agent is a killed task");
      } else {
        assert.equal((await settled("failed"))?.status, "failed");
      }
      assert.equal(notifications.length, 1);
      assert.doesNotMatch(notifications[0]!, /\(resumed\)/u, "the first ending is not a resumed run");

      const sent = await port.sendMessage!({
        sessionId,
        parentToolCallId: "call_parent",
        to: "agent_resume",
        message: "Continue from where you stopped.",
        summary: "Continue",
        workingDirectory: outputRootDir,
        workspaceRoot: outputRootDir,
        trace,
      } as never);
      assert.equal((sent as { status?: string }).status, "success", JSON.stringify(sent));
      assert.equal((sent as { delivery?: string }).delivery, "resumed_background");
      assert.match((sent as { message?: string }).message ?? "", /resumed it in the background/u, "the caller is told at once that it was resumed");

      assert.equal((await settled("completed"))?.status, "completed");
      assert.equal(runs.length, 2);
      assert.equal(runs[1]!.resumeFromStore, true, "the resumed run restores the stored transcript");
      assert.equal(runs[1]!.prompt, "Continue from where you stopped.");
      assert.equal(runs[0]!.resumeFromStore, undefined, "the first run starts fresh");
      const spawned = events.filter((event) => event.type === "subagent_spawned");
      assert.ok(
        spawned.some((event) => (event.payload as { resumed?: boolean }).resumed === true),
        "the parent's transcript gets a spawned event marked resumed",
      );
      const deadline = Date.now() + 5_000;
      while (notifications.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(notifications.length, 2);
      assert.match(notifications[1]!, /Agent general-purpose task &quot;Continue&quot; \(resumed\) completed\./u, "the completion notice says it was resumed");
    } finally {
      holdFirst();
      await rm(outputRootDir, { recursive: true, force: true });
    }
  });
}
