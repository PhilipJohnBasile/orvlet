import assert from "node:assert/strict";
import test from "node:test";
import type { BackgroundWorkSummary, WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import { dotLiveWorkItems } from "../src/settings/dot/dotLiveWorkModel.ts";

function work(overrides: Partial<BackgroundWorkSummary>): BackgroundWorkSummary {
  return {
    workId: "work-1",
    kind: "bash",
    title: "Run checks",
    status: "running",
    startedAt: 10,
    anchorRowId: null,
    ...overrides,
  };
}

function workflowRun(runId: string): WorkflowRunState {
  return {
    runId,
    status: "running",
    usage: { spentTokens: 0, nodesUsed: 0 },
    actors: [],
    nodes: [],
    lastEventSequence: 0,
  };
}

test("Dot live-work detail joins commands, workflows and agents through the existing task model", () => {
  const items = dotLiveWorkItems({
    backgroundWorks: [
      work({ workId: "run-checks" }),
      work({ workId: "blocked-work", cancellable: false }),
      work({ workId: "finished-work", status: "resultPending" }),
      work({
        workId: "workflow-work",
        kind: "workflow",
        title: "Release pipeline",
        startedAt: 20,
      }),
      work({
        workId: "agent-work",
        kind: "subagent",
        title: "Inspect tests",
        childSessionId: "child-1",
        startedAt: 30,
      }),
    ],
    runningSubagents: [
      {
        childSessionId: "child-1",
        subagentType: "reviewer",
        title: "Inspect tests",
        status: "running",
      },
    ],
    workflowRuns: [workflowRun("workflow-work"), workflowRun("workflow-without-work")],
  });

  assert.deepEqual(
    items.map((item) => ({
      kind: item.kind,
      title: item.title,
      workId: item.stop?.kind === "work" ? item.stop.workId : undefined,
      childSessionId: item.agent?.childSessionId,
      workflowRunId: item.workflow?.runId,
    })),
    [
      {
        kind: "workflow",
        title: "Release pipeline",
        workId: "workflow-work",
        childSessionId: undefined,
        workflowRunId: "workflow-work",
      },
      {
        kind: "command",
        title: "Run checks",
        workId: "run-checks",
        childSessionId: undefined,
        workflowRunId: undefined,
      },
      {
        kind: "command",
        title: "Run checks",
        workId: undefined,
        childSessionId: undefined,
        workflowRunId: undefined,
      },
      {
        kind: "agent",
        title: "Inspect tests",
        workId: "agent-work",
        childSessionId: "child-1",
        workflowRunId: undefined,
      },
      {
        kind: "workflow",
        title: "",
        workId: undefined,
        childSessionId: undefined,
        workflowRunId: "workflow-without-work",
      },
    ],
  );
  assert.equal(
    items.some((item) => item.key.includes("finished-work")),
    false,
  );
});
