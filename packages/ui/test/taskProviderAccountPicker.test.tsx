// specs/provider-account-switcher.md "Per-task account": the composer's Account menu reads the
// task's account through the task service (via useTaskProviderAccount), lists names and hints, sends
// the chosen id, returns to the active account and re-reads on the Host's change event.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskProviderAccountPicker.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { OrvletWorkspaceEvent, TaskProviderAccountView } from "@orvlet/shared";

const PERSONAL = "a-000000000001";
const WORK = "a-000000000002";
const WORKSPACE = "/work/project";
const IDENTITY = "remote:ssh:box:/work/project";

test("the composer Account menu shows and changes the task's own account", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  const names = [
    "window", "document", "navigator", "HTMLElement", "Element", "Node", "DocumentFragment", "Event",
    "CustomEvent", "FocusEvent", "MutationObserver", "MouseEvent", "PointerEvent", "KeyboardEvent",
    "getComputedStyle", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  class InertObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: InertObserver });
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    hasPointerCapture: { configurable: true, value: () => false },
    setPointerCapture: { configurable: true, value: () => undefined },
    releasePointerCapture: { configurable: true, value: () => undefined },
    scrollIntoView: { configurable: true, value: () => undefined },
  });
  const { createRoot } = await import("react-dom/client");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { V4ComposerAccountPicker, shouldShowTaskAccountMenu } = await import("../src/v4/composer/V4ComposerAccountPicker.js");

  // The Host side, in memory: one provider with two accounts; the task's choice by id only.
  let taskAccountId: string | null = null;
  const reads: unknown[] = [];
  const writes: unknown[] = [];
  const listeners = new Set<(event: OrvletWorkspaceEvent) => void>();
  const view = (): TaskProviderAccountView => ({
    providerId: "accounts-example",
    accounts: [
      { id: PERSONAL, name: "Personal", hint: "…1a2b" },
      { id: WORK, name: "Work", hint: "…3c4d" },
    ],
    activeAccountId: PERSONAL,
    taskAccountId,
  });
  const services = {
    orvletTaskService: {
      getTaskProviderAccount: async (params: unknown) => {
        reads.push(params);
        return view();
      },
      setTaskProviderAccount: async (params: { accountId: string | null }) => {
        writes.push(params);
        taskAccountId = params.accountId;
        return view();
      },
      onDynamicWorkspaceEvent: () => (listener: (event: OrvletWorkspaceEvent) => void) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    },
  };
  const root = createRoot(dom.window.document.getElementById("root")!);
  const flush = async () => {
    for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  };
  const trigger = () => dom.window.document.querySelector<HTMLButtonElement>('[data-testid="v4-composer-task-account"]');
  const choose = async (label: string) => {
    await act(async () => {
      trigger()!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }));
    });
    const option = Array.from(dom.window.document.querySelectorAll<HTMLElement>('[role="option"]')).find((item) =>
      item.textContent?.startsWith(label),
    );
    assert.ok(option, `${label} is listed`);
    await act(async () => {
      option.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true, button: 0 }));
      option.click();
    });
    await flush();
  };
  try {
    assert.equal(shouldShowTaskAccountMenu({ ...view(), accounts: view().accounts.slice(0, 1) }), false);
    assert.equal(
      shouldShowTaskAccountMenu({ ...view(), accounts: view().accounts.slice(0, 1), taskAccountId: WORK }),
      true,
      "a task that still names an account can always return to the active one",
    );
    await act(async () =>
      root.render(
        createElement(
          ServiceProvider,
          { services: services as never },
          createElement(V4ComposerAccountPicker, {
            workspacePath: WORKSPACE,
            workspaceIdentity: IDENTITY,
            taskId: "sess_a",
            providerId: "accounts-example",
            disabled: false,
          }),
        ),
      ),
    );
    await flush();
    assert.deepEqual(reads[0], {
      taskId: "sess_a",
      workspacePath: WORKSPACE,
      workspaceIdentity: IDENTITY,
      providerId: "accounts-example",
    });
    assert.ok(trigger());
    assert.equal(trigger()!.getAttribute("aria-label"), "Account for this task");
    assert.equal(trigger()!.textContent?.includes("Active account (Personal)"), true);

    await choose("Work");
    assert.deepEqual(writes, [
      { taskId: "sess_a", workspacePath: WORKSPACE, workspaceIdentity: IDENTITY, providerId: "accounts-example", accountId: WORK },
    ]);
    assert.equal(trigger()!.textContent?.includes("Work"), true);
    assert.equal(dom.window.document.body.textContent?.includes("provider:"), false);

    await choose("Active account");
    assert.equal((writes[1] as { accountId: unknown }).accountId, null);

    // A change made elsewhere (another window) is re-read on the Host's event for this task.
    taskAccountId = WORK;
    const before = reads.length;
    await act(async () => {
      for (const listener of listeners) {
        listener({ type: "workspace_task_annotations_changed", workspacePath: WORKSPACE, workspaceIdentity: IDENTITY, taskId: "other" });
        listener({ type: "workspace_task_annotations_changed", workspacePath: WORKSPACE, taskId: "sess_a" });
      }
    });
    await flush();
    assert.equal(reads.length, before, "events of another task or a same-path local workspace are ignored");
    await act(async () => {
      for (const listener of listeners) {
        listener({ type: "workspace_task_annotations_changed", workspacePath: WORKSPACE, workspaceIdentity: IDENTITY, taskId: "sess_a" });
      }
    });
    await flush();
    assert.equal(reads.length, before + 1);
    assert.equal(trigger()!.textContent?.includes("Work"), true);
  } finally {
    await act(async () => root.unmount());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
