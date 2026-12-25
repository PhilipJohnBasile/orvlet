// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pluginSurfaceFocusRow1507.test.tsx
// Row 1507 (specs/plugin-surfaces.md, "Lifecycle"): keyboard focus is never left on a removed plugin
// page, and a plugin listing mounted after a plugin change reads the Host again. The real
// `PluginSurfaceView`, `usePluginSurfaces` and the side pane's keyboard close helper in JSDOM with a
// fake Local Host plugin service and artifact platform.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import {
  closeSidePaneTabKeepingFocus,
  sidePaneTabCloseFocusOrder,
} from "../src/app-shell/sidePaneTabCloseFocus.js";
import { createArtifactSidePaneTab } from "../src/artifacts/openArtifactSidePane.js";
import type { PluginSurfaceArtifactTarget } from "../src/artifacts/artifactSidePaneTab.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { PluginSurfaceView } from "../src/plugin-surfaces/PluginSurfaceView.js";
import { getPluginSurfacesChangeVersion, notifyPluginSurfacesChanged } from "../src/plugin-surfaces/pluginSurfaceLifecycle.js";
import { usePluginSurfaces } from "../src/plugin-surfaces/usePluginSurfaces.js";
import { registerBaseWorkspaceServices } from "../src/store/remoteWorkspaceSessionStore.js";

const doc = testDom.window.document;
const flush = async () => {
  for (let index = 0; index < 4; index++) await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
};

test("the focus order after a keyboard close is the next tab, then the previous ones", () => {
  assert.deepEqual(sidePaneTabCloseFocusOrder(["a", "b", "c"], "b"), ["c", "a"]);
  assert.deepEqual(sidePaneTabCloseFocusOrder(["a", "b", "c"], "c"), ["b", "a"]);
  assert.deepEqual(sidePaneTabCloseFocusOrder(["a"], "a"), []);
  assert.deepEqual(sidePaneTabCloseFocusOrder(["a"], "x"), []);
});

test("closing a side pane tab with the keyboard moves focus to a neighbour tab, then the composer", async () => {
  const host = doc.createElement("div");
  host.innerHTML = `
    <div role="tablist">
      <div role="tab" tabindex="0" data-side-pane-tab-id="a">A</div>
      <div role="tab" tabindex="0" data-side-pane-tab-id="b">B</div>
      <div role="tab" tabindex="0" data-side-pane-tab-id="c">C</div>
    </div>
    <div contenteditable="true" tabindex="0" data-testid="v4-composer-input"></div>`;
  doc.body.append(host);
  const tab = (id: string) => host.querySelector<HTMLElement>(`[data-side-pane-tab-id="${id}"]`)!;
  const closeWithKeyboard = async (id: string) => {
    const trigger = tab(id);
    trigger.focus();
    assert.equal(doc.activeElement, trigger);
    closeSidePaneTabKeepingFocus(trigger, id, () => trigger.remove());
    await new Promise((resolve) => setTimeout(resolve, 60));
  };
  try {
    await closeWithKeyboard("b");
    assert.equal(doc.activeElement, tab("c"), "the next tab");
    await closeWithKeyboard("c");
    assert.equal(doc.activeElement, tab("a"), "the previous tab when it was the last");
    await closeWithKeyboard("a");
    assert.equal(doc.activeElement?.getAttribute("data-testid"), "v4-composer-input", "the composer when no tab is left");

    // Focus that already moved somewhere real is left alone.
    const other = doc.createElement("button");
    host.append(other);
    const extra = doc.createElement("div");
    extra.setAttribute("data-side-pane-tab-id", "d");
    extra.tabIndex = 0;
    host.querySelector('[role="tablist"]')!.append(extra);
    extra.focus();
    closeSidePaneTabKeepingFocus(extra, "d", () => {
      extra.remove();
      other.focus();
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(doc.activeElement, other);
  } finally {
    host.remove();
  }
});

test("a plugin page closed by a re-check while it had focus hands focus to the tab's message", async () => {
  let enabled = true;
  registerBaseWorkspaceServices({
    pluginManagementService: {
      listPluginSurfaces: async () => ({
        surfaces: enabled
          ? [{ pluginId: "notes@local", pluginName: "Notes", kind: "panel", id: "notes", title: "Notes", capabilities: ["storage"] }]
          : [],
      }),
      readPluginSurface: async () => ({ html: "<title>Notes</title>", capabilities: ["storage"] }),
      pluginStorage: async () => ({ found: false }),
    },
  } as unknown as IServiceAccessor);
  const platform = {
    artifacts: { mountMcpApp: async () => ({ url: `orvlet-artifact://mcp-${"a".repeat(40)}/${"b".repeat(64)}/index.html` }) },
    openExternal: () => {},
  } as unknown as IPlatformService;
  const target: PluginSurfaceArtifactTarget = {
    kind: "plugin-surface",
    pluginId: "notes@local",
    pluginName: "Notes",
    surfaceKind: "panel",
    surfaceId: "notes",
    title: "Notes",
  };
  const tab = createArtifactSidePaneTab({ taskId: "task-1", workspacePath: "/work", target });
  const container = doc.createElement("div");
  doc.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <PluginSurfaceView tab={tab} target={target} />
        </PlatformProvider>,
      ),
    );
    await flush();
    const webview = doc.querySelector<HTMLElement>('[data-testid="mcp-app-webview"]');
    assert.ok(webview, "the page is mounted");
    // In Electron a webview takes focus; JSDOM needs a tab index for the same.
    webview.tabIndex = 0;
    webview.focus();
    assert.equal(doc.activeElement, webview);

    enabled = false;
    await act(async () => notifyPluginSurfacesChanged());
    await flush();
    const message = doc.querySelector<HTMLElement>('[data-testid="plugin-surface-unavailable"]');
    assert.ok(message, "the page is closed");
    assert.equal(message.textContent, "This plugin is not enabled.");
    assert.equal(doc.querySelector('[data-testid="mcp-app-webview"]'), null, "the webview is removed");
    assert.equal(doc.activeElement, message, "focus moved to the message, not to the page body");

    // A page closed while focus was elsewhere does not take focus.
    enabled = true;
    await act(async () => notifyPluginSurfacesChanged());
    await flush();
    assert.ok(doc.querySelector('[data-testid="mcp-app-webview"]'), "reloaded once it is offered again");
    const outside = doc.createElement("button");
    doc.body.append(outside);
    outside.focus();
    enabled = false;
    await act(async () => notifyPluginSurfacesChanged());
    await flush();
    assert.ok(doc.querySelector('[data-testid="plugin-surface-unavailable"]'));
    assert.equal(doc.activeElement, outside, "focus outside the page stays where it was");
    outside.remove();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a plugin listing mounted after a plugin change reads the Host again instead of a cached listing", async () => {
  let listings = 0;
  let offered = false;
  registerBaseWorkspaceServices({
    pluginManagementService: {
      listPluginSurfaces: async () => {
        listings += 1;
        return {
          surfaces: offered
            ? [{ pluginId: "notes@local", pluginName: "Notes", kind: "panel", id: "notes", title: "Notes", capabilities: ["storage"] }]
            : [],
        };
      },
    },
  } as unknown as IServiceAccessor);
  const seen: string[][] = [];
  function Listing() {
    const surfaces = usePluginSurfaces({ workspacePath: "/listing" });
    seen.push(surfaces.map((surface) => surface.id));
    return null;
  }
  const container = doc.createElement("div");
  doc.body.append(container);
  let root = createRoot(container);
  try {
    await act(async () => root.render(<Listing />));
    await flush();
    assert.equal(listings, 1);
    assert.deepEqual(seen.at(-1), []);

    // The task view (and its listing) is gone while the plugin store installs the plugin.
    await act(async () => root.unmount());
    offered = true;
    const before = getPluginSurfacesChangeVersion();
    notifyPluginSurfacesChanged();
    assert.equal(getPluginSurfacesChangeVersion(), before + 1, "the change is counted without a mounted listing");

    root = createRoot(container);
    await act(async () => root.render(<Listing />));
    await flush();
    assert.equal(listings, 2, "the Host was asked again");
    assert.deepEqual(seen.at(-1), ["notes"], "the installed panel is offered at once");

    // Without a change the listing is reused (within its 30 s lifetime).
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<Listing />));
    await flush();
    assert.equal(listings, 2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
