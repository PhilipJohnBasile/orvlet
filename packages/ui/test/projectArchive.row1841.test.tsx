// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/projectArchive.row1841.test.tsx
// Row 1841 (extends row 919; specs/sidebar-organization.md, "Task triage"): the project menu's
// "Archive all tasks in this project…" archives every task of the project together, and only after
// one confirmation that states how many tasks and which project. Cancelling archives nothing.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import enUS from "../src/i18n/locales/en-US.js";
import { archiveProjectTasks, selectProjectArchiveCandidates } from "../src/sidebar-tasks/projectArchive.js";
import { useSidebarTaskActions } from "../src/sidebar-tasks/useSidebarTaskActions.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";

const messages = enUS as Record<string, string>;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 24);

function task(taskId: string, patch: Partial<OrvletTaskMeta> = {}): OrvletTaskMeta {
  return {
    taskId,
    workspacePath: "/work/app",
    title: `Task ${taskId}`,
    status: "completed",
    createdAt: NOW - 90 * DAY,
    updatedAt: NOW - 60 * DAY,
    ...patch,
  } as OrvletTaskMeta;
}

const describe = (kind: "all" | "inactive", count: number, project: string) => ({
  title: `${kind}:${count}:${project}`,
  description: "d",
});

test("archive all covers every listed task; archive inactive keeps recent and unread ones", () => {
  const tasks = [
    task("old"),
    task("recent", { updatedAt: NOW - DAY }),
    task("running", { status: "running" } as never),
    task("unread", { unreadAt: NOW - 10 * DAY } as never),
  ];
  assert.deepEqual(selectProjectArchiveCandidates("all", tasks, NOW).map((entry) => entry.taskId), ["old", "recent", "running", "unread"]);
  assert.deepEqual(selectProjectArchiveCandidates("inactive", tasks, NOW).map((entry) => entry.taskId), ["old"]);
});

test("the scoped archive reads the whole project list and asks once with the count and the project", async () => {
  const asked: Array<{ targets: string[]; title: string }> = [];
  const outcome = await archiveProjectTasks({
    kind: "all",
    project: { workspacePath: "/work/app", label: "app", remoteSessionId: "remote-1" },
    now: NOW,
    listTasks: async () => [task("a"), task("b"), task("c")],
    archiveTargets: async (targets, confirmation) => {
      asked.push({ targets: targets.map((target) => `${target.task.taskId}@${target.remoteSessionId}`), title: confirmation.title });
      return true;
    },
    describe,
  });
  assert.equal(outcome, "archived");
  assert.deepEqual(asked, [{ targets: ["a@remote-1", "b@remote-1", "c@remote-1"], title: "all:3:app" }]);
  const cancelled = await archiveProjectTasks({
    kind: "all",
    project: { workspacePath: "/work/app", label: "app" },
    now: NOW,
    listTasks: async () => [task("a")],
    archiveTargets: async () => false,
    describe,
  });
  assert.equal(cancelled, "cancelled");
  assert.equal(
    await archiveProjectTasks({ kind: "all", project: { workspacePath: "/w", label: "w" }, now: NOW, listTasks: async () => [], archiveTargets: async () => true, describe }),
    "empty",
  );
  assert.equal(
    await archiveProjectTasks({
      kind: "all",
      project: { workspacePath: "/w", label: "w" },
      now: NOW,
      listTasks: async () => {
        throw new Error("offline");
      },
      archiveTargets: async () => true,
      describe,
    }),
    "list-failed",
  );
});

test("the menu's confirmation names the number of tasks and the project in English", () => {
  assert.equal(
    messages["workspaceSidebar.archiveAllTitle"]?.replace("{count}", "3").replace("{project}", "app"),
    "Archive 3 tasks in app?",
  );
  assert.ok(messages["workspaceSidebar.archiveAllInProject"]);
  assert.match(messages["workspaceSidebar.archiveAllDescription"] ?? "", /archiv/iu);
});

const flush = async () => {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

test("through the real sidebar actions, nothing is archived until the confirmation is accepted", async () => {
  const archived: string[] = [];
  const services = {
    settingService: { get: async () => ({}), update: async () => ({}) },
    broadcastService: { send: async () => undefined, subscribe: () => () => undefined },
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
    gitService: { listWorktrees: async () => ({ worktrees: [] }) },
    orvletTaskService: {
      archiveTask: async (scope: { taskId: string }) => {
        archived.push(scope.taskId);
        return task(scope.taskId, { archivedAt: NOW } as never);
      },
      unarchiveTask: async (scope: { taskId: string }) => task(scope.taskId),
    },
  };
  let actions: ReturnType<typeof useSidebarTaskActions> | null = null;
  function Probe() {
    actions = useSidebarTaskActions();
    return null;
  }
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={{} as never}>
          <ServiceProvider services={services as never}>
            <Probe />
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  try {
    const targets = [task("a"), task("b"), task("c")].map((entry) => ({ task: entry }));
    const confirmation = { title: "Archive 3 tasks in app?", description: "They move to Archived." };

    // Cancel: the dialog was shown, nothing was archived.
    let performed: boolean | undefined;
    const cancelledRun = actions!.archiveTargets(targets, confirmation).then((value) => (performed = value));
    await flush();
    const pending = useConfirmDialogStore.getState().pendingRequest;
    assert.equal(pending?.title, "Archive 3 tasks in app?");
    assert.equal(pending?.description?.startsWith("They move to Archived."), true);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(false));
    await cancelledRun;
    assert.equal(performed, false);
    assert.deepEqual(archived, []);

    // Confirm: every task of the project is archived.
    const confirmedRun = actions!.archiveTargets(targets, confirmation);
    await flush();
    assert.ok(useConfirmDialogStore.getState().pendingRequest, "the dialog is shown again");
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    assert.equal(await confirmedRun, true);
    assert.deepEqual([...archived].sort(), ["a", "b", "c"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the project menu offers the action and routes it through the scoped archive", () => {
  const menu = readFileSync(new URL("../src/sidebar-tasks/ProjectTriageMenuItems.tsx", import.meta.url), "utf8");
  assert.match(menu, /data-testid="workspace-archive-all" onSelect=\{\(\) => void archiveScope\("all"\)\}/u);
  assert.match(menu, /archiveTargets: actions\.archiveTargets/u);
  assert.match(menu, /archiveProjectTasks\(\{/u);
});
