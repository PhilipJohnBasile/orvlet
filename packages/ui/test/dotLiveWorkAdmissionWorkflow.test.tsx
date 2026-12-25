import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildAgentManagerGroups,
  isLiveAgentManagerStatus,
} from "../src/agent-manager/agentManagerModel.js";
import { DotLiveWorkList } from "../src/settings/dot/DotLiveWorkList.tsx";
import { dotWorkReports } from "../src/settings/dot/dotWorkReports.js";
import { testDom } from "./domGlobals.js";

const NOW = 1_800_000_000_000;
const document = testDom.window.document;

function session(
  sessionId: string,
  activity: Pick<NonNullable<SessionSummary["activity"]>, "subagentsRunning"> | undefined,
  workflowStatus?: "pending" | "running",
): SessionSummary {
  return {
    workspaceId: "workspace-one",
    sessionId,
    title: `Task ${sessionId}`,
    phase: "completedSuccess",
    sessionEnded: true,
    hasBackgroundWork: false,
    lastActivityAt: NOW,
    createdAt: NOW - 60_000,
    agentProfile: { id: "dot", name: "Juniper" },
    ...(activity
      ? {
          activity: {
            inputTokens: 0,
            outputTokens: 0,
            subagents:
              activity.subagentsRunning > 0
                ? [
                    {
                      childSessionId: `child-${sessionId}`,
                      subagentType: "Research",
                      title: "Research result",
                      status: "running",
                    },
                  ]
                : [],
            subagentsRunning: activity.subagentsRunning,
            subagentsEnded: 0,
          },
        }
      : {}),
    ...(workflowStatus
      ? {
          workflowActivity: {
            runs: [
              {
                runId: `workflow-${sessionId}`,
                status: workflowStatus,
                phases: [],
                agentsWorking: 0,
              },
            ],
          },
        }
      : {}),
  };
}

test("completed Dot tasks with live workflow or subagent summaries pass live-work admission", async () => {
  const groups = buildAgentManagerGroups({
    now: NOW,
    projects: [
      {
        workspacePath: "/work/project-one",
        workspaceIdentity: "repo:project-one",
        label: "Project One",
        isNoProject: false,
      },
    ],
    indexes: [
      {
        workspacePath: "/work/project-one",
        workspaceIdentity: "repo:project-one",
        sessions: [
          session("workflow-pending", undefined, "pending"),
          session("workflow-running", undefined, "running"),
          session("subagent-running", { subagentsRunning: 1 }),
        ],
      },
    ],
    lookupTask: () => ({ listed: true, archived: false }),
  });

  const entries = groups.flatMap((group) => group.entries);
  assert.deepEqual(
    entries.map((entry) => `${entry.taskId}:${entry.status}`).sort(),
    [
      "subagent-running:running",
      "workflow-pending:running",
      "workflow-running:running",
    ],
  );
  assert.ok(entries.every((entry) => isLiveAgentManagerStatus(entry.status)));

  const reports = dotWorkReports(groups);
  assert.deepEqual(
    reports.map((report) => report.entry.taskId).sort(),
    ["subagent-running", "workflow-pending", "workflow-running"],
  );

  const container = document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<DotLiveWorkList reports={reports} />));
    assert.match(container.textContent ?? "", /Task workflow-pending/u);
    assert.match(container.textContent ?? "", /Task workflow-running/u);
    assert.match(container.textContent ?? "", /Task subagent-running/u);
    assert.equal(container.querySelectorAll('button[aria-expanded="false"]').length, 3);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
