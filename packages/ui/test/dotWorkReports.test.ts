import assert from "node:assert/strict";
import test from "node:test";
import type { AgentManagerEntry, AgentManagerGroup } from "../src/agent-manager/agentManagerModel.ts";
import { dotWorkReports } from "../src/settings/dot/dotWorkReports.ts";

function entry(key: string, profileId?: string): AgentManagerEntry {
  return {
    key,
    projectKey: "project",
    taskId: key,
    workspacePath: "/work/project",
    title: key,
    status: "done",
    since: 1,
    lastActivityAt: 1,
    ...(profileId ? { agentProfile: { id: profileId, name: "Juniper" } } : {}),
    subagents: [],
    subagentsRunning: 0,
    subagentsEnded: 0,
    workflowRuns: [],
  };
}

function group(
  key: string,
  label: string,
  isRemote: boolean,
  entries: AgentManagerEntry[],
): AgentManagerGroup {
  return {
    key,
    hostKey: isRemote ? "remote-session" : "__base__",
    label,
    isRemote,
    isNoProject: false,
    entries,
  };
}

test("dot reports keep local dot tasks from every project, with status and report preview intact", () => {
  const first = entry("first", "dot");
  first.lastReply = "The document is ready.";
  first.changedFiles = 2;
  const second = entry("second", "dot");
  second.status = "running";

  const reports = dotWorkReports([
    group("p1", "Project One", false, [first]),
    group("p2", "Project Two", false, [second, entry("ordinary", "default")]),
  ]);

  assert.deepEqual(reports.map((report) => [report.projectLabel, report.entry.taskId]), [
    ["Project One", "first"],
    ["Project Two", "second"],
  ]);
  assert.equal(reports[0]?.entry.lastReply, "The document is ready.");
  assert.equal(reports[0]?.entry.changedFiles, 2);
  assert.equal(reports[1]?.entry.status, "running");
});

test("a remote dot with the same profile id is not combined with this machine's dot", () => {
  const reports = dotWorkReports([
    group("local", "Local project", false, [entry("local-dot", "dot")]),
    group("remote", "Remote project", true, [entry("remote-dot", "dot")]),
  ]);

  assert.deepEqual(reports.map((report) => report.entry.taskId), ["local-dot"]);
});
