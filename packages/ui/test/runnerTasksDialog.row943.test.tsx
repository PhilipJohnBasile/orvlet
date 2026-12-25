// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/runnerTasksDialog.row943.test.tsx
// Ledger row 943, specs/cloud-runner-sessions.md "Desktop: Runner tasks": a local project's menu and
// the command palette open Runner tasks; the dialog lists the project's tasks with each status, the
// New runner task form sends the environment identity the user saw (with the mode and history
// warnings), Fetch result opens the runner's changes, and Apply asks first and shows a refusal in
// place. The Local Host methods are fakes here; the Host side is runnerTaskOperations.row943.test.ts.
import { testDom } from "./domGlobals.js";
import { pickSelectOption } from "./pickSelectOption.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { RUNNER_TASK_MODE_LABELS } from "../src/runner-tasks/runnerTaskLabels.js";
import type { IServiceAccessor } from "@orvlet/services";
import type {
  RunnerEnvironmentSummary,
  RunnerTaskApplyResult,
  RunnerTaskDiffView,
  RunnerTaskList,
  RunnerTaskSummary,
} from "@orvlet/shared";

Object.assign(globalThis, { React });

const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { DropdownMenu, DropdownMenuContent } = await import("../src/components/ui/dropdown-menu.js");
const { ProjectAuthoringMenuItems } = await import("../src/project-authoring/ProjectAuthoringMenuItems.js");
const { ProjectAuthoringHost } = await import("../src/project-authoring/ProjectAuthoringHost.js");
const { addProjectAuthoringListener, requestProjectAuthoring } = await import("../src/project-authoring/projectAuthoringRequests.js");
const { createQuickPickCommands } = await import("../src/quickpick/quickPickCommands.js");
const labels = await import("../src/runner-tasks/runnerTaskLabels.js");

const settle = (ms = 20) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
async function waitFor(read: () => boolean, label: string) {
  for (let index = 0; index < 250; index += 1) {
    if (read()) return;
    await settle();
  }
  assert.fail(`Timed out: ${label}`);
}
const doc = () => testDom.window.document;
const byTestId = (id: string) => doc().querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = (element: Element | null) => act(async () => (element as HTMLElement).click());
const disabled = (id: string) => (byTestId(id) as HTMLButtonElement).disabled;
async function typeText(id: string, value: string) {
  const area = byTestId(id) as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(area, value);
    area.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

const ROOT = "/Users/dev/app";

function task(id: string, overrides: Partial<RunnerTaskSummary>): RunnerTaskSummary {
  return {
    id,
    environment: "build",
    runnerIdentity: "ssh://runner/~/runners/app",
    localRoot: ROOT,
    mode: "edit",
    startedAt: "2026-10-09T05:00:00.000Z",
    snapshotHistory: false,
    leftOut: [],
    fetchedBranch: null,
    appliedAt: null,
    live: null,
    note: null,
    ...overrides,
  };
}

const finished = task("r-00000000000a", { live: { state: "finished", exitCode: 0 } });
const running = task("r-00000000000b", { live: { state: "running" } });
const failed = task("r-00000000000c", { live: { state: "finished", exitCode: 2 } });
const unreachable = task("r-00000000000d", { note: "runner not reachable" });
const moved = task("r-00000000000e", { note: "recorded for ssh://old/~/runners/app" });

const environment: RunnerEnvironmentSummary = {
  environment: { name: "build", host: "runner", directory: "~/runners/app" },
  identity: "ssh://runner/~/runners/app",
  provision: null,
};

const PATCH = [
  "diff --git a/runner-output.txt b/runner-output.txt",
  "new file mode 100644",
  "index 0000000..1111111",
  "--- /dev/null",
  "+++ b/runner-output.txt",
  "@@ -0,0 +1 @@",
  "+made on the runner",
  "",
].join("\n");

function fakeService(options: { refuseApply?: boolean; notRepository?: boolean } = {}) {
  const calls: Array<[string, unknown]> = [];
  let tasks = [finished, running, failed, unreachable, moved];
  const diff = (): RunnerTaskDiffView => ({
    task: tasks.find((candidate) => candidate.id === finished.id)!,
    from: "a".repeat(40),
    to: "b".repeat(40),
    files: [{ path: "runner-output.txt", added: 1, deleted: 0 }],
    stat: " runner-output.txt | 1 +",
    patch: PATCH,
    truncated: false,
  });
  const service = {
    async listRunnerTasks(request: unknown): Promise<RunnerTaskList> {
      calls.push(["list", request]);
      return options.notRepository ? { repositoryRoot: null, tasks: [] } : { repositoryRoot: ROOT, tasks };
    },
    async listRunnerEnvironments() {
      calls.push(["environments", null]);
      return [environment];
    },
    async startRunnerTask(request: unknown) {
      calls.push(["start", request]);
      const started = task("r-00000000000f", { live: { state: "running" }, mode: "yolo", snapshotHistory: true });
      tasks = [started, ...tasks];
      return { task: started, leftOut: [".env"] };
    },
    async getRunnerTask(request: { id: string }) {
      calls.push(["get", request]);
      return { task: finished, remoteSessionId: "ses-1", lastMessage: "Runner done.", stderrTail: "" };
    },
    async fetchRunnerTask(request: { id: string }) {
      calls.push(["fetch", request]);
      tasks = tasks.map((candidate) => (candidate.id === request.id ? { ...candidate, fetchedBranch: `orvlet/runner-${request.id}`, live: null } : candidate));
      return { task: tasks.find((candidate) => candidate.id === request.id)!, branch: `orvlet/runner-${request.id}`, leftOut: [], stat: "" };
    },
    async diffRunnerTask(request: unknown) {
      calls.push(["diff", request]);
      return diff();
    },
    async applyRunnerTask(request: { id: string }): Promise<RunnerTaskApplyResult> {
      calls.push(["apply", request]);
      if (options.refuseApply) {
        throw new Error("Error: The runner's changes do not apply to your files: error: patch failed: README.md:1. Nothing was changed. Review the branch orvlet/runner-r-00000000000a and merge what you need.");
      }
      const applied = { ...tasks.find((candidate) => candidate.id === request.id)!, appliedAt: "2026-10-09T06:00:00.000Z", live: null };
      return { task: applied, files: diff().files, stat: diff().stat, changed: true };
    },
  };
  return { service, calls };
}

async function openDialog(options: Parameters<typeof fakeService>[0] = {}) {
  const fake = fakeService(options);
  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ServiceProvider services={{ environmentService: fake.service } as unknown as IServiceAccessor}>
          <ProjectAuthoringHost onOpenTask={() => {}} />
        </ServiceProvider>
      </OrvletIntlProvider>,
    ),
  );
  await act(async () => {
    assert.equal(requestProjectAuthoring({ kind: "runner-tasks", target: { workspacePath: `${ROOT}/src` } }), true);
  });
  await waitFor(() => byTestId("runner-tasks-dialog") !== null, "the dialog");
  return {
    ...fake,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("the project menu and the command palette offer Runner tasks for local projects only", async () => {
  const received: unknown[] = [];
  const removeListener = addProjectAuthoringListener((request) => received.push(request));
  const container = doc().createElement("div");
  doc().body.append(container);
  const root = createRoot(container);
  const render = (props: { workspaceIdentity?: string; remoteSessionId?: string }) =>
    act(async () =>
      root.render(
        <OrvletIntlProvider>
          <DropdownMenu open>
            <DropdownMenuContent>
              <ProjectAuthoringMenuItems workspacePath={ROOT} {...props} />
            </DropdownMenuContent>
          </DropdownMenu>
        </OrvletIntlProvider>,
      ),
    );
  await render({});
  await settle();
  const item = byTestId("project-menu-runner-tasks");
  assert.ok(item, "a local project lists Runner tasks…");
  assert.equal(item.textContent?.trim(), "Runner tasks…");
  await click(item);
  await settle();
  assert.deepEqual(received, [{ kind: "runner-tasks", target: { workspacePath: ROOT } }]);
  await render({ workspaceIdentity: "remote:ssh:host:22:dev:/srv/app", remoteSessionId: "remote-1" });
  await settle();
  assert.equal(byTestId("project-menu-runner-tasks"), null, "a remote project has no Runner tasks entry");
  await act(async () => root.unmount());
  container.remove();
  removeListener();

  let opened = 0;
  const noop = () => {};
  const options = {
    allowOpenWorkspace: true,
    isSidebarVisible: true,
    themeTarget: "dark" as const,
    shortcuts: { newTask: "", openWorkspace: "", toggleSidebar: "", toggleTerminal: "" },
    handlers: {
      createTask: noop, openWorkspace: noop, openSettings: noop, openSkillsSettings: noop, openMcpSettings: noop, switchTheme: noop,
      openFeedback: noop, exportLogs: noop, openProductDocs: noop, toggleSidebar: noop, toggleTerminal: noop, togglePreview: noop,
      openTerminalTab: noop, openBrowserTab: noop, openReviewTab: noop,
      openRunnerTasks: () => {
        opened += 1;
      },
    },
  };
  const command = createQuickPickCommands(options).find((candidate) => candidate.id === "runner-tasks");
  assert.ok(command, "the palette lists Runner tasks when a local project is current");
  assert.equal(command.titleId, "quickPick.command.runnerTasks");
  command.run();
  assert.equal(opened, 1);
  assert.equal(
    createQuickPickCommands({ ...options, handlers: { ...options.handlers, openRunnerTasks: null } }).some((candidate) => candidate.id === "runner-tasks"),
    false,
  );
});

test("the dialog lists the project's tasks with each status and offers actions by state", async () => {
  const dialog = await openDialog();
  try {
    await waitFor(() => byTestId(`runner-task-row-${finished.id}`) !== null, "the task rows");
    assert.deepEqual(dialog.calls[0], ["list", { workspacePath: `${ROOT}/src` }]);
    const status = (id: string) => byTestId(`runner-task-status-${id}`)?.textContent;
    assert.equal(status(finished.id), "Finished");
    assert.equal(status(running.id), "Running");
    assert.equal(status(failed.id), "Failed (exit code 2)");
    assert.equal(status(unreachable.id), "Runner not reachable");
    assert.equal(status(moved.id), "Recorded for ssh://old/~/runners/app (not queried)");

    await click(byTestId(`runner-task-row-${running.id}`));
    assert.equal(disabled("runner-task-fetch"), true, "a running task cannot be fetched");
    assert.equal(disabled("runner-task-show-changes"), true);
    assert.equal(disabled("runner-task-apply"), true);
    await click(byTestId(`runner-task-row-${unreachable.id}`));
    assert.equal(disabled("runner-task-fetch"), true, "an unreachable runner is not fetched from");

    await click(byTestId(`runner-task-row-${finished.id}`));
    assert.equal(disabled("runner-task-fetch"), false);
    assert.equal(disabled("runner-task-apply"), true, "apply needs a fetched result");
    await click(byTestId("runner-task-details"));
    await waitFor(() => byTestId("runner-task-detail") !== null, "the details");
    assert.match(byTestId("runner-task-detail")!.textContent ?? "", /Runner session: ses-1/u);
    assert.match(byTestId("runner-task-detail")!.textContent ?? "", /Runner done\./u);

    await click(byTestId("runner-task-fetch"));
    await waitFor(() => byTestId("runner-task-changes") !== null, "the changes after fetch");
    assert.deepEqual(dialog.calls.slice(-2).map(([name]) => name), ["fetch", "diff"]);
    assert.match(byTestId("runner-task-fetched")!.textContent ?? "", /Fetched into the branch orvlet\/runner-r-00000000000a\. Your current branch and files are unchanged\./u);
    assert.ok(byTestId("runner-task-file-runner-output.txt"), "the changed file is listed");
    assert.match(byTestId("runner-task-file-diff")!.textContent ?? "", /made on the runner/u);
    assert.doesNotMatch(byTestId("runner-task-file-diff")!.textContent ?? "", /\+\+\+ b\//u, "file headers are not repeated");
    assert.match(byTestId(`runner-task-row-${finished.id}`)!.textContent ?? "", /Fetched into orvlet\/runner-r-00000000000a/u);
    assert.equal(status(finished.id), "Finished", "the runner's last answer stays after a fetch");

    // Apply asks first, with the changes shown and their count.
    const applyCalls = () => dialog.calls.filter(([name]) => name === "apply").length;
    await click(byTestId("runner-task-apply"));
    await waitFor(() => byTestId("runner-task-apply-confirm") !== null, "the apply question");
    assert.match(byTestId("runner-task-apply-confirm")!.textContent ?? "", new RegExp(`Apply the runner's changes to ${ROOT}\\? 1 file changes in your working tree\\. Nothing is committed and new files stay untracked\\.`, "u"));
    assert.equal(applyCalls(), 0, "nothing is applied before the answer");
    await click(byTestId("runner-task-apply-confirmed"));
    await waitFor(() => byTestId("runner-task-applied") !== null, "the apply result");
    assert.equal(applyCalls(), 1);
    assert.deepEqual(dialog.calls.find(([name]) => name === "apply")?.[1], { workspacePath: `${ROOT}/src`, id: finished.id });
    assert.match(byTestId("runner-task-applied")!.textContent ?? "", /1 file changed\. Nothing was committed\./u);
    assert.match(byTestId(`runner-task-row-${finished.id}`)!.textContent ?? "", /Applied /u);
  } finally {
    await dialog.unmount();
  }
});

test("New runner task sends the environment identity, mode and history the user chose", async () => {
  const dialog = await openDialog();
  try {
    await waitFor(() => byTestId(`runner-task-row-${finished.id}`) !== null, "the task rows");
    await click(byTestId("runner-task-new"));
    await waitFor(() => byTestId("runner-task-new-form") !== null, "the form");
    assert.match(byTestId("runner-task-environment")!.textContent ?? "", /^build — /u);
    assert.equal(byTestId("runner-task-mode")!.textContent, RUNNER_TASK_MODE_LABELS.edit, "Edit is the default mode");
    assert.equal(disabled("runner-task-start"), true, "an instruction is required");
    await pickSelectOption(byTestId("runner-task-mode")!, RUNNER_TASK_MODE_LABELS.yolo);
    assert.equal(byTestId("runner-task-full-access-warning")?.textContent, "Full access: the runner task runs tools without asking.");
    await click(byTestId("runner-task-history"));
    assert.match(byTestId("runner-task-history-warning")?.textContent ?? "", /including any secret committed and later removed/u);
    await typeText("runner-task-instruction", "Rename the heading");
    assert.equal(disabled("runner-task-start"), false);
    const listsBefore = dialog.calls.filter(([name]) => name === "list").length;
    await click(byTestId("runner-task-start"));
    await waitFor(() => byTestId("runner-task-left-out") !== null, "the left-out notice");
    assert.deepEqual(dialog.calls.find(([name]) => name === "start")?.[1], {
      environment: "build",
      expectedIdentity: "ssh://runner/~/runners/app",
      instruction: "Rename the heading",
      mode: "yolo",
      history: true,
      workspacePath: `${ROOT}/src`,
    });
    assert.equal(byTestId("runner-task-left-out")?.textContent, "Left out (may contain secrets): .env");
    assert.equal(byTestId("runner-task-new-form"), null, "the form closes after a start");
    assert.ok(dialog.calls.filter(([name]) => name === "list").length > listsBefore, "the list is asked again");
    await waitFor(() => byTestId("runner-task-row-r-00000000000f") !== null, "the new task row");
  } finally {
    await dialog.unmount();
  }
});

test("a refused apply is shown in place; a folder outside Git cannot start a task", async () => {
  const dialog = await openDialog({ refuseApply: true });
  try {
    await waitFor(() => byTestId(`runner-task-row-${finished.id}`) !== null, "the task rows");
    await click(byTestId(`runner-task-row-${finished.id}`));
    await click(byTestId("runner-task-fetch"));
    await waitFor(() => byTestId("runner-task-changes") !== null, "the changes");
    await click(byTestId("runner-task-apply"));
    await waitFor(() => byTestId("runner-task-apply-confirm") !== null, "the apply question");
    await click(byTestId("runner-task-apply-confirmed"));
    await waitFor(() => byTestId("runner-task-error") !== null, "the refusal");
    assert.equal(
      byTestId("runner-task-error")!.textContent,
      "The runner's changes do not apply to your files: error: patch failed: README.md:1. Nothing was changed. Review the branch orvlet/runner-r-00000000000a and merge what you need.",
    );
    assert.equal(byTestId("runner-task-applied"), null);
  } finally {
    await dialog.unmount();
  }
  const outside = await openDialog({ notRepository: true });
  try {
    await waitFor(() => byTestId("runner-task-not-repository") !== null, "the not-a-repository message");
    assert.equal(byTestId("runner-task-not-repository")!.textContent, "This project is not a Git repository with a commit; runner tasks snapshot a Git repository.");
    assert.equal(disabled("runner-task-new"), true);
  } finally {
    await outside.unmount();
  }
});

test("labels: status words, fetch availability and the patch split by file", () => {
  assert.equal(labels.runnerTaskStatusLabel({ live: { state: "missing" }, note: null }), "No longer on the runner");
  assert.equal(labels.runnerTaskStatusLabel({ live: { state: "stopped" }, note: null }), "Stopped");
  assert.equal(labels.runnerTaskStatusLabel({ live: null, note: "environment build was removed" }), "Environment build was removed (not queried)");
  assert.equal(labels.runnerTaskStatusLabel({ live: null, note: null }), "Status not checked");
  assert.equal(labels.canFetchRunnerTask({ live: { state: "stopped" }, note: null }), true);
  assert.equal(labels.canFetchRunnerTask({ live: { state: "missing" }, note: null }), false);
  const files = labels.splitRunnerTaskPatch(`${PATCH}diff --git a/b.txt b/b.txt\nindex 1..2 100644\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-old\n+new\n`);
  assert.deepEqual(files.map((file) => file.path), ["runner-output.txt", "b.txt"]);
  assert.deepEqual(files[1]!.lines, ["@@ -1 +1 @@", "-old", "+new"]);
});
