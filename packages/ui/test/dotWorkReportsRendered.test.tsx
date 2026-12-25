import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AgentManagerEntry } from "../src/agent-manager/agentManagerModel.ts";
import { DotWorkReportsList } from "../src/settings/dot/DotWorkReportsList.tsx";
import type { DotWorkReport } from "../src/settings/dot/dotWorkReports.ts";
import { testDom } from "./domGlobals.js";

const document = testDom.window.document;
const wait = () => new Promise((resolve) => setTimeout(resolve, 10));

function report(): DotWorkReport {
  const entry: AgentManagerEntry = {
    key: "local-project\u0000task-1",
    projectKey: "local-project",
    taskId: "task-1",
    workspacePath: "/work/project-one",
    workspaceIdentity: "repo:project-one",
    title: "Prepare release notes",
    agentProfile: { id: "dot", name: "Juniper" },
    status: "done",
    since: 1_800_000_000_000,
    lastActivityAt: 1_800_000_000_000,
    lastReply: "The release notes are ready for review.",
    changedFiles: 2,
    subagents: [],
    subagentsRunning: 0,
    subagentsEnded: 0,
    workflowRuns: [],
  };
  return { key: entry.key, projectLabel: "Project One", entry };
}

test("Bot Activity renders a finished report and opens it with its workspace identity", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  let opened: unknown;
  const onOpen = (event: Event) => {
    opened = (event as CustomEvent<unknown>).detail;
  };
  testDom.window.addEventListener("orvlet:open-task-for-approval", onOpen);

  try {
    await act(async () => root.render(<DotWorkReportsList reports={[report()]} />));
    const text = container.textContent ?? "";
    assert.match(text, /Prepare release notes/u);
    assert.match(text, /Project One · Finished/u);
    assert.match(text, /The release notes are ready for review\./u);
    assert.match(text, /2 changed files/u);

    const button = container.querySelector<HTMLButtonElement>("button");
    assert.ok(button);
    await act(async () => {
      button.click();
      await wait();
    });
    assert.deepEqual(opened, {
      taskId: "task-1",
      workspacePath: "/work/project-one",
      workspaceIdentity: "repo:project-one",
    });
  } finally {
    testDom.window.removeEventListener("orvlet:open-task-for-approval", onOpen);
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
