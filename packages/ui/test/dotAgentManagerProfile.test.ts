import assert from "node:assert/strict";
import test from "node:test";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import { buildAgentManagerGroups } from "../src/agent-manager/agentManagerModel.ts";
import { dotWorkReports } from "../src/settings/dot/dotWorkReports.ts";

function reportsFor(summary: SessionSummary) {
  const groups = buildAgentManagerGroups({
    now: 1_800_000_000_000,
    recentMs: 30 * 24 * 60 * 60 * 1_000,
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
        sessions: [summary],
      },
    ],
    lookupTask: () => ({ listed: true, archived: false }),
  });
  return dotWorkReports(groups);
}

test("Agent Manager preserves the bounded session profile used by Dot Activity", () => {
  const now = 1_800_000_000_000;
  const summary: SessionSummary = {
    sessionId: "dot-task",
    workspaceId: "repo:project-one",
    title: "Release prep",
    agentProfile: { id: "dot", name: "Juniper" },
    phase: "completedSuccess",
    sessionEnded: true,
    hasBackgroundWork: false,
    lastActivityAt: now - 1_000,
    createdAt: now - 60_000,
  };
  const reports = reportsFor(summary);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.entry.agentProfile, { id: "dot", name: "Juniper" });
  assert.equal(reports[0]?.entry.workspaceIdentity, "repo:project-one");
});

test("Dot Activity admits completed-root tasks with pending or running workflow summaries", () => {
  for (const status of ["pending", "running"] as const) {
    const reports = reportsFor({
      sessionId: `dot-workflow-${status}`,
      workspaceId: "repo:project-one",
      title: "Release prep",
      agentProfile: { id: "dot", name: "Juniper" },
      phase: "completedSuccess",
      sessionEnded: true,
      hasBackgroundWork: false,
      workflowActivity: {
        runs: [
          {
            runId: `workflow-${status}`,
            status,
            phases: [],
            agentsWorking: 0,
          },
        ],
      },
      lastActivityAt: 1_799_999_999_000,
      createdAt: 1_799_999_940_000,
    });

    assert.equal(reports.length, 1, `${status} workflow should remain visible in Dot Activity`);
    assert.equal(reports[0]?.entry.status, "running");
    assert.equal(reports[0]?.entry.workflowRuns[0]?.status, status);
  }
});

test("Dot Activity admits completed-root tasks with running subagent activity", () => {
  const reports = reportsFor({
    sessionId: "dot-subagent",
    workspaceId: "repo:project-one",
    title: "Release prep",
    agentProfile: { id: "dot", name: "Juniper" },
    phase: "completedSuccess",
    sessionEnded: true,
    hasBackgroundWork: false,
    activity: {
      inputTokens: 0,
      outputTokens: 0,
      subagents: [],
      subagentsRunning: 1,
      subagentsEnded: 0,
    },
    lastActivityAt: 1_799_999_999_000,
    createdAt: 1_799_999_940_000,
  });

  assert.equal(reports.length, 1, "running subagent should remain visible in Dot Activity");
  assert.equal(reports[0]?.entry.status, "running");
  assert.equal(reports[0]?.entry.subagentsRunning, 1);
});
