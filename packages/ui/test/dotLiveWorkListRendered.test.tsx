import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AgentManagerEntry } from "../src/agent-manager/agentManagerModel.ts";
import { DotLiveWorkList } from "../src/settings/dot/DotLiveWorkList.tsx";
import type { DotWorkReport } from "../src/settings/dot/dotWorkReports.ts";
import { testDom } from "./domGlobals.js";

const document = testDom.window.document;

function report(taskId: string, status: AgentManagerEntry["status"]): DotWorkReport {
  const entry: AgentManagerEntry = {
    key: `local-project\u0000${taskId}`,
    projectKey: "local-project",
    taskId,
    workspacePath: "/work/project-one",
    workspaceIdentity: "repo:project-one",
    title: `Task ${taskId}`,
    agentProfile: { id: "dot", name: "Juniper" },
    status,
    since: 1_800_000_000_000,
    lastActivityAt: 1_800_000_000_000,
    currentTool: "SearchFiles",
    subagents: [],
    subagentsRunning: 0,
    subagentsEnded: 0,
    workflowRuns: [],
  };
  return { key: entry.key, projectLabel: "Project One", entry };
}

test("Dot Activity lists live local task summaries and waits for selection before leasing detail", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <DotLiveWorkList reports={[report("task-live", "running"), report("task-done", "done")]} />,
      ),
    );

    assert.match(container.textContent ?? "", /Task task-live/u);
    assert.match(container.textContent ?? "", /Project One · In progress · SearchFiles/u);
    assert.doesNotMatch(container.textContent ?? "", /Task task-done/u);
    assert.equal(
      container.querySelectorAll('[data-testid="settings-dot-live-task-live"]').length,
      0,
    );
    assert.equal(container.querySelectorAll('button[aria-expanded="false"]').length, 1);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
