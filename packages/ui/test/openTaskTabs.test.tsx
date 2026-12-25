// specs/session-tab-strip.md: the window's session tabs and the real strip.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/openTaskTabs.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  cancelPendingTabClose,
  closeTaskTab,
  forgetTaskTab,
  openTaskTab,
  useOpenTaskTabsStore,
  type OpenTaskTabsState,
} from "../src/lib/openTaskTabs.js";
import { useTaskQueryCacheStore } from "../src/store/taskQueryCacheStore.js";

// The strip resolves project display names through the settings service; no service exists here.
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    useSettings: () => ({ settings: {}, update: async () => {} }),
  },
});
const { OpenTaskTabStrip } = await import("../src/app-shell/OpenTaskTabStrip.js");

const task = (taskId: string, workspacePath = "/work/app", workspaceIdentity?: string) => ({
  taskId,
  workspacePath,
  ...(workspaceIdentity ? { workspaceIdentity } : {}),
});
const keys = (state: OpenTaskTabsState) => state.tabs.map((tab) => tab.taskId);

test("tabs open after the selected one, reselect, close to a neighbour, trim and forget", () => {
  let state: OpenTaskTabsState = { tabs: [], selectedKey: null };
  state = openTaskTab(state, task("a"), 1);
  state = openTaskTab(state, task("b"), 2);
  state = openTaskTab(state, task("a"), 3);
  assert.deepEqual(keys(state), ["a", "b"], "reopening only selects");
  state = openTaskTab(state, task("c"), 4);
  assert.deepEqual(keys(state), ["a", "c", "b"], "inserted after the selected tab");
  // The same task id in another project (or a remote one) is another tab.
  state = openTaskTab(state, task("c", "/work/app", "ssh://box/work/app"), 5);
  assert.equal(state.tabs.length, 4);

  const closing = state.selectedKey!;
  const closed = closeTaskTab(state, closing);
  assert.equal(closed.open?.taskId, "b", "the right neighbour opens");
  assert.equal(closed.state.tabs.length, 4, "the tab waits until the window shows the neighbour");
  assert.equal(closed.state.selectedKey, closing, "and stays selected meanwhile");
  const reselected = openTaskTab(closed.state, task("c", "/work/app", "ssh://box/work/app"), 6);
  assert.equal(reselected.pendingCloseKey, closing, "the closing task shown again changes nothing");
  const shown = openTaskTab(closed.state, closed.open!, 6);
  assert.deepEqual(keys(shown), ["a", "c", "b"], "gone once the neighbour shows");
  assert.equal(shown.selectedKey, closed.open!.key);
  const failed = cancelPendingTabClose(closed.state, closing);
  assert.deepEqual([failed.tabs.length, failed.selectedKey, failed.pendingCloseKey], [4, closing, undefined], "the neighbour did not open: the tab stays selected");
  const last = closeTaskTab({ tabs: shown.tabs, selectedKey: shown.tabs.at(-1)!.key }, shown.tabs.at(-1)!.key);
  assert.equal(last.open?.taskId, "c", "the left neighbour when there is no right one");
  const other = closeTaskTab(state, state.tabs[0]!.key);
  assert.equal(other.open, null, "closing an unselected tab opens nothing");
  assert.equal(other.state.tabs.length, 3, "and removes it at once");
  const only = { tabs: [state.tabs[0]!], selectedKey: state.tabs[0]!.key };
  assert.deepEqual(closeTaskTab(only, only.selectedKey), { state: only, open: null }, "the only tab stays with its task");

  let many: OpenTaskTabsState = { tabs: [], selectedKey: null };
  for (let index = 0; index < 5; index += 1) many = openTaskTab(many, task(`t${index}`), index, 3);
  assert.deepEqual(keys(many), ["t2", "t3", "t4"], "the least recently used tabs go first");
  assert.deepEqual(keys(forgetTaskTab(many, many.tabs[1]!.key)), ["t2", "t4"]);
});

test("the strip lists open tasks, switches, closes without touching the task, and moves with arrows", async () => {
  useOpenTaskTabsStore.setState({ tabs: [], selectedKey: null });
  const store = useOpenTaskTabsStore.getState();
  store.open(task("one"));
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const opened: Array<[string, string, string | undefined]> = [];
  const render = () =>
    root.render(
      <OrvletIntlProvider>
        <OpenTaskTabStrip onOpenTask={(path, id, identity) => void opened.push([path, id, identity])} />
      </OrvletIntlProvider>,
    );
  await act(async () => render());
  const doc = testDom.window.document;
  try {
    assert.equal(doc.querySelector('[data-testid="open-task-tab-strip"]'), null, "hidden with a single tab");
    await act(async () => {
      store.open(task("two"));
      store.open(task("three", "/work/site"));
    });
    const cacheState = useTaskQueryCacheStore.getState() as unknown as { taskMetaByEntityKey: Record<string, unknown> };
    await act(async () => {
      useTaskQueryCacheStore.setState({
        taskMetaByEntityKey: {
          ...cacheState.taskMetaByEntityKey,
          "/work/app::one": { taskId: "one", title: "Fix the parser", status: "idle" },
          "/work/app::two": { taskId: "two", title: "Write docs", status: "running" },
        },
      } as never);
    });
    const tabs = [...doc.querySelectorAll<HTMLButtonElement>("[role=tab]")];
    assert.deepEqual(
      tabs.map((tab) => tab.textContent),
      ["Fix the parser", "Write docs", "New task"],
      "titles only: the sidebar already groups tasks by project",
    );
    assert.equal(tabs[2]!.title, "New task · site", "the tooltip names the project");
    assert.equal(tabs[2]!.getAttribute("aria-selected"), "true");
    assert.ok(doc.querySelector('[data-open-task-tab="/work/app::two"] [data-open-task-tab-running]'));

    await act(async () => tabs[0]!.click());
    assert.deepEqual(opened.at(-1), ["/work/app", "one", undefined]);

    // Arrow keys move focus between tabs.
    tabs[2]!.focus();
    await act(async () => {
      tabs[2]!.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    assert.equal(doc.activeElement, tabs[0]);

    // Closing the selected tab opens its neighbour; the tab goes when the window shows it (the
    // window records its open task in the store), and the task itself is untouched.
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-open-task-tab-close="/work/site::three"]')!.click());
    assert.deepEqual(opened.at(-1), ["/work/app", "two", undefined]);
    await act(async () => useOpenTaskTabsStore.getState().open(task("two")));
    assert.deepEqual(useOpenTaskTabsStore.getState().tabs.map((tab) => tab.taskId), ["one", "two"]);

    // Closing the selected tab and then selecting it again (the neighbour did not open) keeps it,
    // even when the window later shows another task.
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-open-task-tab-close="/work/app::two"]')!.click());
    assert.equal(useOpenTaskTabsStore.getState().pendingCloseKey, "/work/app::two");
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-open-task-tab="/work/app::two"] [role=tab]')!.click());
    assert.equal(useOpenTaskTabsStore.getState().pendingCloseKey, null);
    await act(async () => useOpenTaskTabsStore.getState().open(task("one")));
    assert.deepEqual(useOpenTaskTabsStore.getState().tabs.map((tab) => tab.taskId), ["one", "two"]);
    assert.ok(useTaskQueryCacheStore.getState().taskMetaByEntityKey["/work/app::one"], "the task is untouched");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a tab names its project only when another project has a tab with the same title", async () => {
  useOpenTaskTabsStore.setState({ tabs: [], selectedKey: null });
  const store = useOpenTaskTabsStore.getState();
  store.open(task("a1"));
  store.open(task("a2"));
  store.open(task("s1", "/work/site"));
  const cacheState = useTaskQueryCacheStore.getState() as unknown as { taskMetaByEntityKey: Record<string, unknown> };
  useTaskQueryCacheStore.setState({
    taskMetaByEntityKey: {
      ...cacheState.taskMetaByEntityKey,
      "/work/app::a1": { taskId: "a1", title: "Fix tests", status: "idle" },
      "/work/app::a2": { taskId: "a2", title: "Release notes", status: "idle" },
      "/work/site::s1": { taskId: "s1", title: "Fix tests", status: "idle" },
    },
  } as never);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <OpenTaskTabStrip onOpenTask={() => {}} />
        </OrvletIntlProvider>,
      ),
    );
    const tabs = [...testDom.window.document.querySelectorAll<HTMLButtonElement>("[role=tab]")];
    assert.deepEqual(
      tabs.map((tab) => tab.textContent),
      ["Fix testsapp", "Release notes", "Fix testssite"],
    );
  } finally {
    await act(async () => root.unmount());
  }
});
