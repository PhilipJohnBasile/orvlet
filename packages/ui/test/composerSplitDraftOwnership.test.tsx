import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useDraftConfigControl } from "../src/v4/composer/useDraftConfigControl.js";
import {
  persistV4ComposerDraft,
  readV4ComposerDraft,
  V4_DRAFT_SCOPE_ROOT,
} from "../src/v4/composer/composerDraftStore.js";
import { collectWorkbenchLayout } from "../src/v4/workbenchLayout.js";
import type { PaneLayoutNode } from "../src/v4/paneLayoutTree.js";
import { V4_PRIMARY_PANE_ID } from "../src/v4/paneLayoutTree.js";
import {
  promotePrimaryDraftSidePanes,
  resetPrimaryDraftWorkspaceChoices,
} from "../src/v4/promotePrimaryDraftSidePanes.js";
import { addDraftSessionPromotedListener } from "../src/lib/draftSessionPromotion.js";
import { adoptDraftSidePaneTabs, openBrowserSidePane } from "../src/lib/workspaceSidePane.js";
import { openSidePaneSplit } from "../src/lib/sidePaneRegions.js";
import { useDraftAgentProfileStore } from "../src/store/draftAgentProfileStore.js";
import { useDraftPermissionProfileStore } from "../src/store/draftPermissionProfileStore.js";
import { useDraftExternalAgentStore } from "../src/store/draftExternalAgentStore.js";

type Control = ReturnType<typeof useDraftConfigControl>;
type Pane = {
  id: string;
  workspaceIdentity?: string;
  sessionId?: string | null;
  localDraftScopeId?: string;
};
const workspacePath = "/split-draft-test";

async function mountDrafts(initialPanes: Pane[]) {
  const element = testDom.window.document.createElement("div");
  testDom.window.document.body.append(element);
  const root = createRoot(element);
  const controls = new Map<string, Control>();
  const services = {
    settingService: { get: async () => ({}), update: async () => undefined },
    broadcastService: { send: () => undefined, onMessage: () => () => undefined },
    orvletSessionService: {},
  } as never;
  function Probe({ pane }: { pane: Pane }) {
    const control = useDraftConfigControl({
      workspacePath,
      workspaceIdentity: pane.workspaceIdentity,
      sessionId: pane.sessionId ?? null,
      localDraftScopeId: pane.localDraftScopeId,
      modelSelectionService: null,
      agentStartupAllowed: false,
    });
    controls.set(pane.id, control);
    return <output data-pane={pane.id}>{control.composerDraft.text}</output>;
  }
  const render = async (panes: Pane[]) => {
    await act(async () => root.render(
      <ServiceProvider services={services}>
        <PlatformProvider platform={{} as never}>
          <TabStoreProvider>
            {panes.map((pane) => <Probe key={pane.id} pane={pane} />)}
          </TabStoreProvider>
        </PlatformProvider>
      </ServiceProvider>,
    ));
  };
  await render(initialPanes);
  return {
    control: (id: string) => {
      const control = controls.get(id);
      assert.ok(control);
      return control;
    },
    text: (id: string) => element.querySelector(`[data-pane="${id}"]`)?.textContent,
    render,
    dispose: async () => {
      await act(async () => root.unmount());
      element.remove();
    },
  };
}

function saved(scope: string, identity?: string) {
  return readV4ComposerDraft(workspacePath, identity, scope);
}

test("new split drafts start empty and edits or promotion preserve the primary draft", async () => {
  testDom.window.localStorage.clear();
  persistV4ComposerDraft(workspacePath, undefined, V4_DRAFT_SCOPE_ROOT, {
    text: "Keep this unsent draft", mode: "build", fastMode: true,
  });
  // A stale persisted pane key must not become a new pane's in-memory draft.
  persistV4ComposerDraft(workspacePath, undefined, "pane:right", {
    text: "Old pane content", mode: "build",
  });
  const panes: Pane[] = [
    { id: "primary" },
    { id: "right", localDraftScopeId: "pane:right" },
    { id: "down", localDraftScopeId: "pane:down" },
  ];
  const mounted = await mountDrafts(panes);
  try {
    assert.equal(mounted.text("primary"), "Keep this unsent draft");
    assert.equal(mounted.text("right"), "");
    assert.equal(mounted.text("down"), "");
    const primaryBefore = saved(V4_DRAFT_SCOPE_ROOT);
    await act(async () => {
      mounted.control("right").replaceComposerDraft({
        text: "Right pane request", mode: "build", fastMode: false,
        modelSelection: { providerId: "local", modelId: "model-a" },
      });
      mounted.control("down").updateComposerContent({ text: "Lower pane request" });
    });
    assert.deepEqual(saved(V4_DRAFT_SCOPE_ROOT), primaryBefore);
    assert.equal(saved("pane:right")?.text, "Old pane content");
    assert.equal(saved("pane:down"), null);
    assert.equal(mounted.text("primary"), "Keep this unsent draft");
    assert.equal(mounted.text("right"), "Right pane request");
    assert.equal(mounted.text("down"), "Lower pane request");

    await act(async () => mounted.control("right").promoteComposerDraft(" created-right "));
    assert.equal(saved("created-right")?.text, "Right pane request");
    assert.equal(saved("created-right")?.fastMode, false);
    assert.deepEqual(saved("created-right")?.modelSelection, {
      providerId: "local", modelId: "model-a",
    });
    assert.deepEqual(saved(V4_DRAFT_SCOPE_ROOT), primaryBefore);
    assert.equal(mounted.text("down"), "Lower pane request");

    await act(async () => mounted.control("primary").updateComposerContent({ text: "Main edit" }));
    assert.equal(saved(V4_DRAFT_SCOPE_ROOT)?.text, "Main edit");
    assert.equal(mounted.text("right"), "Right pane request");
    assert.equal(mounted.text("down"), "Lower pane request");
    await mounted.render(panes.filter((pane) => pane.id !== "down"));
    await mounted.render(panes);
    assert.equal(mounted.text("down"), "");
    assert.equal(mounted.text("primary"), "Main edit");

    await act(async () => mounted.control("primary").promoteComposerDraft("created-main"));
    assert.equal(saved("created-main")?.text, "Main edit");
    assert.equal(saved("created-main")?.fastMode, true);
    assert.equal(saved(V4_DRAFT_SCOPE_ROOT), null);
    await mounted.render(panes.map((pane) => pane.id === "right"
      ? { ...pane, sessionId: "created-right" } : pane));
    assert.equal(mounted.text("right"), "Right pane request");
    await act(async () => mounted.control("right").updateComposerContent({ text: "Session follow-up" }));
    assert.equal(saved("created-right")?.text, "Session follow-up");
    await act(async () => mounted.control("right").promoteComposerDraft("must-not-be-created"));
    assert.equal(saved("must-not-be-created"), null);
  } finally {
    await mounted.dispose();
  }
});

test("workspace changes reject stale callbacks and keep equal paths in distinct identity scopes", async () => {
  testDom.window.localStorage.clear();
  persistV4ComposerDraft(workspacePath, "workspace-a", V4_DRAFT_SCOPE_ROOT, {
    text: "A main draft", mode: "build",
  });
  persistV4ComposerDraft(workspacePath, "workspace-b", V4_DRAFT_SCOPE_ROOT, {
    text: "B main draft", mode: "build",
  });
  const mounted = await mountDrafts([
    { id: "primary", workspaceIdentity: " workspace-a " },
    { id: "secondary", workspaceIdentity: " workspace-a ", localDraftScopeId: "pane:secondary" },
  ]);
  try {
    await act(async () => mounted.control("secondary").updateComposerContent({ text: "A pane draft" }));
    const stale = mounted.control("secondary");
    await mounted.render([
      { id: "primary", workspaceIdentity: "workspace-b" },
      { id: "secondary", workspaceIdentity: "workspace-b", localDraftScopeId: "pane:secondary" },
    ]);
    assert.equal(mounted.text("primary"), "B main draft");
    assert.equal(mounted.text("secondary"), "");
    await act(async () => {
      stale.updateComposerContent({ text: "Stale editor response" });
      stale.promoteComposerDraft("stale-created");
    });
    assert.equal(mounted.text("secondary"), "");
    assert.equal(saved("stale-created", "workspace-a"), null);
    assert.equal(saved("stale-created", "workspace-b"), null);
    assert.equal(saved(V4_DRAFT_SCOPE_ROOT, "workspace-a")?.text, "A main draft");
    assert.equal(saved(V4_DRAFT_SCOPE_ROOT, "workspace-b")?.text, "B main draft");
    await act(async () => mounted.control("secondary").updateComposerContent({ text: "B pane draft" }));
    await act(async () => mounted.control("secondary").promoteComposerDraft("new-session"));
    assert.equal(saved("new-session", "workspace-b")?.text, "B pane draft");
    assert.equal(saved("new-session", "workspace-a"), null);
  } finally {
    await mounted.dispose();
  }
});

test("failed task-draft persistence preserves the source draft and local pane content", async () => {
  testDom.window.localStorage.clear();
  persistV4ComposerDraft(workspacePath, undefined, V4_DRAFT_SCOPE_ROOT, {
    text: "Main draft", mode: "build",
  });
  const mounted = await mountDrafts([
    { id: "primary" }, { id: "secondary", localDraftScopeId: "pane:secondary" },
  ]);
  const storagePrototype = Object.getPrototypeOf(testDom.window.localStorage) as Storage;
  const original = storagePrototype.setItem;
  try {
    await act(async () => mounted.control("secondary").updateComposerContent({ text: "Local draft" }));
    storagePrototype.setItem = () => { throw new Error("Test storage quota unavailable"); };
    await act(async () => {
      mounted.control("primary").promoteComposerDraft("failed-main");
      mounted.control("secondary").promoteComposerDraft("failed-secondary");
    });
    assert.equal(saved(V4_DRAFT_SCOPE_ROOT)?.text, "Main draft");
    assert.equal(saved("failed-main"), null);
    assert.equal(saved("failed-secondary"), null);
    assert.equal(mounted.text("primary"), "Main draft");
    assert.equal(mounted.text("secondary"), "Local draft");
  } finally {
    storagePrototype.setItem = original;
    await mounted.dispose();
  }
});

test("compact draft layout is limited to stacked leaves including nested splits", () => {
  const leaf = (paneId: string): PaneLayoutNode => ({ type: "leaf", paneId });
  const row: PaneLayoutNode = {
    type: "split", id: "row", direction: "row", ratio: 0.5,
    first: leaf("primary"), second: leaf("right"),
  };
  assert.ok(collectWorkbenchLayout(leaf("primary")).leaves.every(({ rect }) => rect.height === "100%"));
  assert.ok(collectWorkbenchLayout(row).leaves.every(({ rect }) => rect.height === "100%"));
  const nested: PaneLayoutNode = {
    type: "split", id: "stack", direction: "column", ratio: 0.5,
    first: row, second: leaf("lower"),
  };
  assert.equal(collectWorkbenchLayout(nested).leaves.length, 3);
  assert.ok(collectWorkbenchLayout(nested).leaves.every(({ rect }) => rect.height !== "100%"));
});

test("secondary acceptance preserves primary Browser and split ownership; primary acceptance adopts them", () => {
  let state = openBrowserSidePane(null, {
    tabId: "primary-browser", ownerTaskId: null, workspaceKey: workspacePath,
  });
  state = openBrowserSidePane(state, {
    tabId: "other-task-browser", ownerTaskId: "other-task", workspaceKey: workspacePath,
  });
  state = openSidePaneSplit(state, { workspaceKey: workspacePath, ownerTaskId: null });
  const before = state;
  let events = 0;
  const remove = addDraftSessionPromotedListener((promotion) => {
    events++;
    state = adoptDraftSidePaneTabs(state, promotion)!;
  });
  try {
    promotePrimaryDraftSidePanes("pane:secondary", {
      workspaceKey: workspacePath, sessionId: "secondary-task",
    });
    assert.equal(events, 0);
    assert.equal(state, before);
    assert.equal(state.tabs.find((tab) => tab.id === "primary-browser")?.ownerTaskId, null);
    assert.equal(state.regionSplit?.ownerTaskId, null);
    promotePrimaryDraftSidePanes(V4_PRIMARY_PANE_ID, {
      workspaceKey: workspacePath, sessionId: "primary-task",
    });
    assert.equal(events, 1);
    assert.equal(state.tabs.find((tab) => tab.id === "primary-browser")?.ownerTaskId, "primary-task");
    assert.equal(state.regionSplit?.ownerTaskId, "primary-task");
    assert.equal(state.tabs.find((tab) => tab.id === "other-task-browser")?.ownerTaskId, "other-task");
  } finally {
    remove();
  }
});

test("secondary acceptance does not consume primary pending agent and permission choices", () => {
  const agent = { profileId: "selected-agent", profileName: "Selected agent" };
  const permission = { profileId: "selected-permissions", profileName: "Selected permissions" };
  const external = { agentId: "external-agent", title: "External agent", useWorktree: true };
  for (const key of [workspacePath, "other-workspace"]) {
    useDraftAgentProfileStore.getState().choose(key, agent);
    useDraftPermissionProfileStore.getState().choose(key, permission);
    useDraftExternalAgentStore.getState().choose(key, external);
  }
  const before = [useDraftAgentProfileStore.getState(), useDraftPermissionProfileStore.getState(),
    useDraftExternalAgentStore.getState()];
  resetPrimaryDraftWorkspaceChoices("pane:secondary", workspacePath);
  assert.equal(useDraftAgentProfileStore.getState(), before[0]);
  assert.equal(useDraftPermissionProfileStore.getState(), before[1]);
  assert.equal(useDraftExternalAgentStore.getState(), before[2]);
  resetPrimaryDraftWorkspaceChoices(V4_PRIMARY_PANE_ID, workspacePath);
  assert.equal(useDraftAgentProfileStore.getState().byWorkspaceKey[workspacePath], undefined);
  assert.equal(useDraftPermissionProfileStore.getState().byWorkspaceKey[workspacePath], undefined);
  assert.equal(useDraftExternalAgentStore.getState().byWorkspaceKey[workspacePath], undefined);
  assert.deepEqual(useDraftAgentProfileStore.getState().byWorkspaceKey["other-workspace"], agent);
  assert.deepEqual(useDraftPermissionProfileStore.getState().byWorkspaceKey["other-workspace"], permission);
  assert.deepEqual(useDraftExternalAgentStore.getState().byWorkspaceKey["other-workspace"], external);
  resetPrimaryDraftWorkspaceChoices(V4_PRIMARY_PANE_ID, "other-workspace");
});
