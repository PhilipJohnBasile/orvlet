import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { SettingsTestProviders } from "./settingsTestProviders.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { useAppPanels } from "../src/hooks/useAppPanels.js";
import { getVisibleSidePaneTabs } from "../src/lib/workspaceSidePane.js";
import { resolveSidePaneRegionView } from "../src/lib/sidePaneRegions.js";
import {
  createCodePresentation,
  revealCodePresentationChat,
  resolveCodePresentation,
  type CodePresentation,
} from "../src/app-shell/workspaceMainPanelPlacement.js";

test("the real panel owner keeps Code tabs and commands scoped while another chat is selected", async () => {
  const identity = "ssh:code-owner-fixture";
  let presentation: CodePresentation | null = null;
  let panels!: ReturnType<typeof useAppPanels>;
  const platform = {} as Parameters<typeof useAppPanels>[0]["platform"];
  function Probe({ chatTaskId, workspaceKey }: { chatTaskId: string; workspaceKey: string }) {
    const code = resolveCodePresentation(presentation, { workspaceKey, workspaceMainView: "chat" });
    panels = useAppPanels({
      workspaceAbsPath: "/same/path",
      workspaceIdentity: workspaceKey,
      activeTaskId: code ? code.activeTaskId : chatTaskId,
      sidePaneOwnerId: code ? code.ownerTaskId : chatTaskId,
      isDesktop: true,
      platform,
      defaultWhiteboardNamePrefix: "Board",
    });
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = async (chatTaskId: string, workspaceKey = identity) => {
    await act(async () => root.render(
      <OrvletIntlProvider><SettingsTestProviders platform={platform}>
        <Probe chatTaskId={chatTaskId} workspaceKey={workspaceKey} />
      </SettingsTestProviders></OrvletIntlProvider>,
    ));
  };
  const open = async (name: string) => {
    await act(async () => panels.handleOpenCodeViewer({
      type: "file", path: `/same/path/${name}`, title: name, openMode: "edit",
    }));
  };
  try {
    await render("task-b");
    await open("first.ts");
    const original = panels.sidePaneState!.tabs[0]!;
    presentation = createCodePresentation(identity, "task-b", "task-b");
    presentation = revealCodePresentationChat(presentation, identity);
    await render("task-a");
    assert.equal(panels.sidePaneState!.tabs[0], original);
    assert.deepEqual(getVisibleSidePaneTabs(panels.sidePaneState!.tabs, {
      workspaceKey: identity, ownerTaskId: "task-b",
    }).map((tab) => tab.id), [original.id]);
    await act(async () => panels.handleSplitSidePane("horizontal"));
    await open("second.ts");
    const scoped = getVisibleSidePaneTabs(panels.sidePaneState!.tabs, {
      workspaceKey: identity, ownerTaskId: "task-b",
    });
    assert.equal(scoped.length, 2);
    assert.ok(scoped.every((tab) => tab.ownerTaskId === "task-b"));
    assert.equal(getVisibleSidePaneTabs(panels.sidePaneState!.tabs, {
      workspaceKey: identity, ownerTaskId: "task-a",
    }).length, 0);
    assert.equal(resolveSidePaneRegionView(panels.sidePaneState!, scoped).groups.length, 2);
    // A different remote identity at the same path cannot inherit the retained Code owner.
    await render("task-a", "ssh:other-code-owner-fixture");
    await open("remote.ts");
    assert.equal(panels.sidePaneState!.tabs.length, 1);
    assert.equal(panels.sidePaneState!.tabs[0]!.ownerTaskId, "task-a");
    assert.equal(panels.sidePaneState!.tabs[0]!.workspaceKey, "ssh:other-code-owner-fixture");
    presentation = null;
    await render("task-b");
    assert.equal(getVisibleSidePaneTabs(panels.sidePaneState!.tabs, {
      workspaceKey: identity, ownerTaskId: "task-b",
    }).length, 2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
