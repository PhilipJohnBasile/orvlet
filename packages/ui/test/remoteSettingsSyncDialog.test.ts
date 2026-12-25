// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/remoteSettingsSyncDialog.test.ts
// The Sync settings dialog (specs/remote-settings-sync.md) in JSDOM: it reads both hosts, lists the
// settings that differ per group ("remote → this Mac"), sends one patch with only the checked groups
// to the remote host, and reports the result. The two hosts are in-memory setting stand-ins (the
// real remote Host over SSH is covered by tests/remote-settings-sync.test.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLButtonElement",
  "HTMLInputElement",
  "DocumentFragment",
  "Node",
  "NodeFilter",
  "Element",
  "Event",
  "FocusEvent",
  "MouseEvent",
  "PointerEvent",
  "KeyboardEvent",
  "CustomEvent",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
  "ResizeObserver",
];

class NoLayoutResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

test("the dialog lists the differences and syncs only the checked groups", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    let value =
      name === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : name === "ResizeObserver"
          ? NoLayoutResizeObserver
          : (dom.window as unknown as Record<string, unknown>)[name];
    if (["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name))
      value = (value as (...args: unknown[]) => unknown).bind(dom.window);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    const { createRoot } = await import("react-dom/client");
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
    const { RemoteSettingsSyncDialog } = await import("../src/settings/RemoteSettingsSyncDialog.js");
    const local = {
      get: async () => ({
        memoryEnabled: true,
        recentProjects: ["/Users/me/app"],
        webSearch: { backend: "searxng", searxngUrl: "http://127.0.0.1:8888/" },
        gitWorkflow: { worktreeBranchPrefix: "team/", worktreeRootDirectory: "/Users/me/wt" },
      }) as never,
    };
    const updates: Array<Record<string, unknown>> = [];
    let remoteSettings: Record<string, unknown> = {
      memoryEnabled: false,
      webSearch: { backend: "brave" },
      gitWorkflow: { worktreeRootDirectory: "/srv/wt" },
    };
    const remote = {
      get: async () => remoteSettings as never,
      update: async (patch: Record<string, unknown>) => {
        updates.push(patch);
        remoteSettings = { ...remoteSettings, ...patch };
      },
    };
    const root = createRoot(dom.window.document.getElementById("root")!);
    await act(async () =>
      root.render(
        createElement(
          OrvletIntlProvider,
          null,
          createElement(RemoteSettingsSyncDialog, {
            open: true,
            onOpenChange: () => {},
            localSettingService: local,
            remoteSettingService: remote as never,
            remoteTarget: { kind: "ssh", host: "build.example", username: "me" } as never,
          }),
        ),
      ),
    );
    const body = dom.window.document.body;
    const settle = async (predicate: () => boolean, label: string) => {
      for (let i = 0; i < 200; i += 1) {
        if (predicate()) return;
        await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
      }
      assert.fail(`${label}: ${body.textContent?.slice(0, 800)}`);
    };
    await settle(() => Boolean(body.querySelector("[data-remote-settings-change]")), "differences listed");
    const changeKeys = [...body.querySelectorAll("[data-remote-settings-change]")].map((item) => item.getAttribute("data-remote-settings-change"));
    assert.deepEqual(changeKeys, ["memoryEnabled", "webSearch.backend", "gitWorkflow.worktreeBranchPrefix"]);
    assert.match(body.textContent ?? "", /memoryEnabled: false → true/u);
    assert.match(body.textContent ?? "", /build\.example/u);
    assert.doesNotMatch(body.textContent ?? "", /recentProjects|127\.0\.0\.1|\/Users\/me\/wt/u, "machine-local settings are not offered");
    const promptGroup = body.querySelector('[data-remote-settings-group="promptInjection"]');
    assert.match(promptGroup?.textContent ?? "", /Already the same/u);

    // Uncheck Git worktrees, then sync.
    const gitCheckbox = body.querySelector('[data-remote-settings-group="gitWorktrees"] button[role="checkbox"]') as HTMLElement;
    await act(async () => gitCheckbox.click());
    const syncButton = [...body.querySelectorAll("button")].find((button) => /^Sync \d+ settings$/u.test(button.textContent?.trim() ?? ""));
    assert.equal(syncButton?.textContent?.trim(), "Sync 2 settings");
    await act(async () => syncButton!.click());
    await settle(() => /Synced 2 settings to me@build\.example/u.test(body.textContent ?? ""), "result shown");
    assert.equal(updates.length, 1, "one patch");
    assert.deepEqual(updates[0], { memoryEnabled: true, webSearch: { backend: "searxng" } });
    // Unmounting the dialog schedules Radix's focus-scope events on timers: let them run while the
    // JSDOM globals are still installed, then tear down.
    await act(async () => root.unmount());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  } finally {
    dom.window.close();
    for (const name of DOM_GLOBALS) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
