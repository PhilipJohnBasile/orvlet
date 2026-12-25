// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskContextPopover.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TaskContextPopover } from "../src/task-context/TaskContextPopover.js";
import {
  addTaskWorkbenchActionListener,
  type TaskWorkbenchAction,
  type TaskWorkbenchTarget,
} from "../src/task-context/taskWorkbenchActions.js";

const document = testDom.window.document;
const workspacePath = "/home/tester/project";

interface Calls {
  info: number;
  outputs: unknown[];
  subagents: unknown[];
}

function servicesWithMissingWorkspace(calls: Calls): IServiceAccessor {
  const base = services(calls) as unknown as Record<string, unknown>;
  return {
    ...base,
    fileService: {
      stat: async () => {
        throw new Error("ENOENT: workspace folder missing");
      },
    },
  } as unknown as IServiceAccessor;
}

function services(calls: Calls): IServiceAccessor {
  const disposable = { dispose: () => undefined };
  return {
    systemService: {
      info: async () => {
        calls.info += 1;
        return { homedir: "/home/tester" };
      },
    },
    taskOutputService: {
      listTaskOutputs: async (request: unknown) => {
        calls.outputs.push(request);
        return null;
      },
    },
    orvletAgentService: {
      listSessionSubagents: async (request: unknown) => {
        calls.subagents.push(request);
        return { revision: 1, childSessionIds: [], running: [], ended: { total: 0, items: [] } };
      },
      // The conversation transport subscribes through these two owners; every other
      // conversation method is absent, so the shared projection reports its error state.
      onDynamicConversationFrame: () => () => disposable,
      onAgentRuntimeRestarted: () => disposable,
      subscribeConversationV4: async () => undefined,
      unsubscribeConversationV4: async () => undefined,
    },
  } as unknown as IServiceAccessor;
}

async function flush() {
  for (let index = 0; index < 5; index += 1)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
}

function tree(calls: Calls, popover: React.ReactNode) {
  return (
    <ServiceProvider services={services(calls)}>
      <TabStoreProvider>
        <OrvletIntlProvider>{popover}</OrvletIntlProvider>
      </TabStoreProvider>
    </ServiceProvider>
  );
}

function popoverContent() {
  return document.querySelector<HTMLElement>('[data-testid="task-context-popover"]');
}

async function openPopover(container: HTMLElement) {
  const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Context",
  );
  assert.ok(trigger, "the context trigger renders");
  await act(async () => trigger.click());
  await flush();
  const content = popoverContent();
  assert.ok(content, "the task context card opens");
  return content;
}

function actionButton(content: HTMLElement, label: string) {
  const button = content.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert.ok(button, `${label} is available`);
  return button;
}

test("without a task the card distinguishes unavailable data from known-empty changes and runs no task queries", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const calls: Calls = { info: 0, outputs: [], subagents: [] };
  const render = (changesKnown: boolean) =>
    tree(
      calls,
      <TaskContextPopover
        workspacePath={workspacePath}
        sessionId={null}
        projectName="Example project"
        changesKnown={changesKnown}
      >
        <button type="button">Context</button>
      </TaskContextPopover>,
    );
  try {
    await act(async () => root.render(render(true)));
    assert.equal(popoverContent(), null, "rendering the trigger opens nothing");
    assert.deepEqual(calls.outputs, []);
    assert.deepEqual(calls.subagents, []);

    const content = await openPopover(container);
    assert.match(content.textContent ?? "", /Example project/);
    assert.match(content.textContent ?? "", /~\/project/);
    assert.match(content.textContent ?? "", /No recorded task changes/);
    assert.match(content.textContent ?? "", /Outputs unavailable\./);
    assert.match(content.textContent ?? "", /Subagents unavailable\./);
    assert.match(content.textContent ?? "", /Start a task to add sources/);
    assert.doesNotMatch(content.textContent ?? "", /No outputs yet|No subagents yet/);
    for (const label of [
      "Open Git changes",
      "View task outputs",
      "View all subagents",
      "Add source attachment",
    ]) {
      assert.equal(actionButton(content, label).disabled, true, `${label} needs a task`);
    }
    assert.deepEqual(calls.outputs, [], "no outputs query runs without a task");
    assert.deepEqual(calls.subagents, [], "no subagent query runs without a task");

    await act(async () => root.render(render(false)));
    await flush();
    assert.match(popoverContent()?.textContent ?? "", /Task change totals unavailable/);
    assert.doesNotMatch(popoverContent()?.textContent ?? "", /No recorded task changes/);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a missing workspace folder marks the card unavailable instead of presenting cached empty data", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const calls: Calls = { info: 0, outputs: [], subagents: [] };
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={servicesWithMissingWorkspace(calls)}>
          <TabStoreProvider>
            <OrvletIntlProvider>
              <TaskContextPopover
                workspacePath={workspacePath}
                sessionId="task-a"
                projectName="Example project"
                changesKnown
              >
                <button type="button">Context</button>
              </TaskContextPopover>
            </OrvletIntlProvider>
          </TabStoreProvider>
        </ServiceProvider>,
      ),
    );
    const content = await openPopover(container);
    assert.match(content.textContent ?? "", /Workspace unavailable/);
    assert.match(content.textContent ?? "", /Task changes unavailable while the workspace is missing\./);
    assert.doesNotMatch(content.textContent ?? "", /No recorded task changes/);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a scoped task shows recorded change totals and empty successful outputs and workers", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const calls: Calls = { info: 0, outputs: [], subagents: [] };
  try {
    await act(async () =>
      root.render(
        tree(
          calls,
          <TaskContextPopover
            workspacePath={workspacePath}
            sessionId="task-a"
            projectName="Example project"
            changeSummary={{
              fileCount: 2,
              added: 12,
              removed: 3,
              files: [
                { path: "a.ts", added: 10, removed: 2, writeCount: 1 },
                { path: "b.ts", added: 2, removed: 1, writeCount: 1 },
              ],
            }}
          >
            <button type="button">Context</button>
          </TaskContextPopover>,
        ),
      ),
    );
    assert.deepEqual(calls.outputs, [], "a closed card does not query its owners");

    const content = await openPopover(container);
    assert.match(content.textContent ?? "", /2 files/);
    assert.match(content.textContent ?? "", /\+12/);
    assert.match(content.textContent ?? "", /−3/);
    assert.match(content.textContent ?? "", /No outputs yet/);
    assert.match(content.textContent ?? "", /No subagents yet/);
    assert.doesNotMatch(content.textContent ?? "", /Outputs unavailable|Subagents unavailable/);
    // The fake transport cannot load a conversation snapshot, so sources report their
    // failure instead of presenting an empty successful attachment list.
    assert.match(content.textContent ?? "", /Could not load source attachments\./);
    assert.doesNotMatch(content.textContent ?? "", /No source attachments yet/);
    assert.ok(calls.outputs.length > 0, "opening the card queries task outputs");
    for (const request of calls.outputs)
      assert.deepEqual(request, { workspaceKey: workspacePath, taskId: "task-a" });
    assert.ok(calls.subagents.length > 0, "opening the card queries subagents");
    for (const request of calls.subagents)
      assert.deepEqual(request, {
        workspacePath,
        sessionId: "task-a",
        endedLimit: 20,
      });
  } finally {
    await act(async () => root.unmount());
  }
});

test("card actions reach only the mounted owner of the exact task scope and explain refusal otherwise", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const calls: Calls = { info: 0, outputs: [], subagents: [] };
  const received: TaskWorkbenchAction[] = [];
  const otherHost: TaskWorkbenchAction[] = [];
  const target: TaskWorkbenchTarget = { sessionId: "task-a", workspacePath };
  const stops = [
    addTaskWorkbenchActionListener(target, (action) => {
      received.push(action);
      return true;
    }),
    addTaskWorkbenchActionListener(
      { ...target, workspaceIdentity: "ssh:other-host", remoteSessionId: "elsewhere" },
      (action) => {
        otherHost.push(action);
        return true;
      },
    ),
  ];
  const render = (readOnlyReason?: string) =>
    tree(
      calls,
      <TaskContextPopover
        workspacePath={workspacePath}
        sessionId="task-a"
        projectName="Example project"
        {...(readOnlyReason ? { readOnlyReason } : {})}
      >
        <button type="button">Context</button>
      </TaskContextPopover>,
    );
  try {
    await act(async () => root.render(render()));
    for (const [label, action] of [
      ["Open Git changes", "review"],
      ["View task outputs", "outputs"],
      ["View all subagents", "subagents"],
      ["Add source attachment", "attach"],
    ] as const) {
      const content = await openPopover(container);
      await act(async () => actionButton(content, label).click());
      await flush();
      assert.equal(popoverContent(), null, `the handled ${action} action closes the card`);
    }
    assert.deepEqual(received, ["review", "outputs", "subagents", "attach"]);
    assert.deepEqual(otherHost, [], "the same path on another host never receives the actions");

    const reason = "This task window is read-only.";
    await act(async () => root.render(render(reason)));
    const content = await openPopover(container);
    const addSource = actionButton(content, "Add source attachment");
    assert.equal(addSource.disabled, true);
    assert.equal(addSource.title, reason);
    await act(async () => addSource.click());
    assert.deepEqual(received, ["review", "outputs", "subagents", "attach"]);

    stops.forEach((stop) => stop());
    stops.length = 0;
    await act(async () => actionButton(content, "View task outputs").click());
    await flush();
    assert.ok(popoverContent(), "an unhandled action leaves the card open");
    assert.match(document.body.textContent ?? "", /Open this task to use that action\./);
    assert.deepEqual(received, ["review", "outputs", "subagents", "attach"]);
  } finally {
    stops.forEach((stop) => stop());
    await act(async () => root.unmount());
  }
});
