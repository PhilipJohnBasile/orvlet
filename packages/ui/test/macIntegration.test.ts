// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/macIntegration.test.ts
// Renderer side of specs/shortcuts-and-spotlight.md and specs/multi-folder-projects.md: which bridge
// requests a window answers for a shortcut while "Use Orvlet from other apps" is off, what a window
// reports to the Spotlight index, and which folders the Git panel can show.
import assert from "node:assert/strict";
import test from "node:test";
import type { McpBridgeWindowRequest } from "@orvlet/shared";
import type {
  AgentManagerEntry,
  AgentManagerGroup,
} from "../src/agent-manager/agentManagerModel.js";
import {
  resolveGitRepositoryFolderOptions,
  resolveSelectedGitRepositoryFolder,
} from "../src/hooks/useGitRepositoryFolder.js";
import { isShortcutWindowRequest } from "../src/mcp-bridge/McpBridgeHost.js";
import { buildSpotlightReport } from "../src/spotlight/spotlightReport.js";

const request = (
  method: McpBridgeWindowRequest["method"],
  origin?: "shortcut",
): McpBridgeWindowRequest => ({
  requestId: "r",
  method,
  params: {},
  ...(origin ? { origin } : {}),
});

test("a shortcut may list projects/tasks, open an exact target and start a confirmed task while the bridge is off", () => {
  assert.equal(isShortcutWindowRequest(request("workspaces.list", "shortcut")), true);
  assert.equal(isShortcutWindowRequest(request("tasks.start", "shortcut")), true);
  assert.equal(isShortcutWindowRequest(request("tasks.list", "shortcut")), true);
  assert.equal(
    isShortcutWindowRequest({
      ...request("tasks.open", "shortcut"),
      params: { taskId: "task", workspace: "/repo" },
    }),
    true,
  );
  assert.equal(
    isShortcutWindowRequest({ ...request("tasks.open", "shortcut"), params: { taskId: "task" } }),
    false,
  );
  for (const method of ["tasks.read", "models.list", "knowledge.search", "capabilities"] as const) {
    assert.equal(isShortcutWindowRequest(request(method, "shortcut")), false, method);
  }
  assert.equal(
    isShortcutWindowRequest(request("tasks.start")),
    false,
    "MCP bridge requests need the switch",
  );
});

function entry(
  taskId: string,
  title: string,
  workspacePath: string,
  workspaceIdentity?: string,
): AgentManagerEntry {
  return {
    key: taskId,
    projectKey: workspaceIdentity ?? workspacePath,
    taskId,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    title,
    status: "idle",
    since: 1,
    lastActivityAt: 1_700_000_000_000,
    subagents: [],
    subagentsRunning: 0,
    subagentsEnded: 0,
    workflowRuns: [],
  } as AgentManagerEntry;
}

function group(label: string, entries: AgentManagerEntry[], isRemote = false): AgentManagerGroup {
  return { key: label, hostKey: "local", label, isRemote, isNoProject: false, entries };
}

test("the Spotlight report lists each project's recent tasks by workspace key", () => {
  const { report, projectsWithTasks } = buildSpotlightReport(
    [
      group("app", [entry("t1", "Fix   login\nflow", "/w/app"), entry("t2", "", "/w/app")]),
      group("srv", [entry("t3", "Deploy", "/srv/app", "remote:ssh:box:/srv/app")], true),
    ],
    "Untitled task",
    new Set(),
  );
  assert.deepEqual(report.projects, [
    {
      workspaceKey: "/w/app",
      projectName: "app",
      tasks: [
        { taskId: "t1", title: "Fix login flow", updatedAt: 1_700_000_000_000 },
        { taskId: "t2", title: "Untitled task", updatedAt: 1_700_000_000_000 },
      ],
    },
    {
      workspaceKey: "remote:ssh:box:/srv/app",
      projectName: "srv",
      tasks: [{ taskId: "t3", title: "Deploy", updatedAt: 1_700_000_000_000 }],
    },
  ]);
  assert.deepEqual(projectsWithTasks, ["/w/app", "remote:ssh:box:/srv/app"]);
});

test("an empty project is reported only after it had tasks, so loading never clears the index", () => {
  assert.deepEqual(
    buildSpotlightReport([group("app", [])], "Untitled", new Set()).report.projects,
    [],
  );
  assert.deepEqual(
    buildSpotlightReport([group("app", [])], "Untitled", new Set(["/w/app"])).report.projects,
    [{ workspaceKey: "/w/app", projectName: "", tasks: [] }],
  );
});

test("the Git panel offers the main folder and the usable additional folders only", () => {
  const options = resolveGitRepositoryFolderOptions("/w/app", [
    { path: "/w/lib" },
    { path: "/w/gone", problem: "The folder does not exist." },
    { path: "/w/app" },
  ]);
  assert.deepEqual(options, ["/w/app", "/w/lib"]);
  assert.equal(resolveSelectedGitRepositoryFolder("/w/lib", options), "/w/lib");
  assert.equal(
    resolveSelectedGitRepositoryFolder("/w/gone", options),
    "/w/app",
    "a removed folder falls back",
  );
  assert.equal(resolveSelectedGitRepositoryFolder(undefined, options), "/w/app");
});
