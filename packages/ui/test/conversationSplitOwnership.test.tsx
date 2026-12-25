import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import type { WorkbenchLeafPane } from "../src/v4/WorkbenchPane.js";
import type { PaneWorkspaceScope } from "../src/v4/paneLayoutTree.js";

type LeafProps = ComponentProps<typeof WorkbenchLeafPane>;
const renderedPanes = new Map<string, LeafProps>();
let taskWindow = false;
let keyboardHandlers: Record<string, (() => void) | null | undefined> = {};

// Keep the real host, layout owners and menu hook; isolate conversation transports.
function ConversationStub(props: LeafProps) {
  renderedPanes.set(props.paneId, props);
  const scope = props.binding?.workspaceScope ?? props.primaryBinding?.workspaceScope ?? {
    workspacePath: props.shell.workspacePath,
    workspaceIdentity: props.shell.workspaceIdentity,
    remoteSessionId: props.shell.remoteSessionId,
  };
  const readOnly = props.binding?.readOnly ?? props.primaryBinding?.readOnly ?? props.shell.readOnly;
  return <section data-pane-id={props.paneId} data-focused={String(props.focused)} tabIndex={-1}>
    <textarea aria-label={`Draft ${props.paneId}`} defaultValue="" />
    {props.canSplit && !readOnly ? <>
      <button type="button" onClick={() => props.onSplit?.(props.paneId, "row", scope)}>Right {props.paneId}</button>
      <button type="button" onClick={() => props.onSplit?.(props.paneId, "column", scope)}>Down {props.paneId}</button>
    </> : null}
    <button type="button" onClick={() => props.onFocusRequest(props.paneId)}>Focus {props.paneId}</button>
    <button type="button" onClick={() => props.onBindSession(props.paneId, "created-session")}>Bind {props.paneId}</button>
  </section>;
}

mock.module(new URL("../src/v4/WorkbenchPane.tsx", import.meta.url), {
  namedExports: { WorkbenchLeafPane: ConversationStub },
});
mock.module(new URL("../src/lib/desktopWindowRole.ts", import.meta.url), {
  namedExports: { isTaskWindow: () => taskWindow },
});
mock.module(new URL("../src/hooks/useAppKeyboard.ts", import.meta.url), {
  namedExports: { useAppKeyboard: (handlers: typeof keyboardHandlers) => { keyboardHandlers = handlers; } },
});
const { V4WorkspaceChatArea } = await import("../src/v4/V4WorkspaceChatArea.js");
const { usePaneLayoutStore, leafPaneIds, V4_PRIMARY_PANE_ID } = await import("../src/v4/paneLayoutStore.js");
const { useWorkbenchGroupStore } = await import("../src/v4/workbenchGroupStore.js");
type HostProps = ComponentProps<typeof V4WorkspaceChatArea>;
const localScope: PaneWorkspaceScope = { workspacePath: "/same-path", workspaceIdentity: "local-a" };
const remoteScope: PaneWorkspaceScope = {
  workspacePath: "/same-path", workspaceIdentity: "ssh:other-host:/same-path", remoteSessionId: "remote-route-b",
};
const baseProps: HostProps = { ...localScope, sessionId: null, isDesktop: true };

function resetOwners() {
  taskWindow = false;
  renderedPanes.clear();
  testDom.window.localStorage.clear();
  useWorkbenchGroupStore.getState().configureClientMode("desktop-continuous");
  useWorkbenchGroupStore.getState().resetWorkbenchGroups();
  usePaneLayoutStore.getState().resetToPrimaryPane();
}

async function mount(props: HostProps = baseProps) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<V4WorkspaceChatArea {...props} />));
  return {
    container,
    render: async (next: HostProps) => { await act(async () => root.render(<V4WorkspaceChatArea {...next} />)); },
    close: async () => { await act(async () => root.unmount()); container.remove(); resetOwners(); },
  };
}

async function click(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll("button")].find((entry) => entry.textContent === label);
  assert.ok(button, `missing control ${label}`);
  await act(async () => button.click());
}

test("clicked secondary anchors the split and retains its remote route and neighboring draft", async () => {
  resetOwners();
  usePaneLayoutStore.getState().splitPaneWithBinding(V4_PRIMARY_PANE_ID, "right", {
    workspaceScope: remoteScope, sessionId: "remote-session",
  });
  const secondary = usePaneLayoutStore.getState().focusedPaneId;
  usePaneLayoutStore.getState().focusPane(V4_PRIMARY_PANE_ID);
  const beforeBinding = usePaneLayoutStore.getState().panes[secondary];
  const fixture = await mount();
  try {
    const neighbor = fixture.container.querySelector("textarea")!;
    neighbor.value = "Unsent neighboring draft";
    await click(fixture.container, `Down ${secondary}`);
    const state = usePaneLayoutStore.getState();
    const created = state.focusedPaneId;
    assert.notEqual(created, secondary);
    assert.deepEqual(state.panes[created], { workspaceScope: remoteScope, sessionId: null });
    assert.equal(state.panes[secondary], beforeBinding, "existing session binding remains owned by its pane");
    assert.equal(state.root.type, "split");
    if (state.root.type === "split") {
      assert.equal(state.root.direction, "row");
      assert.equal(state.root.second.type, "split");
      if (state.root.second.type === "split") assert.equal(state.root.second.direction, "column");
      assert.deepEqual(leafPaneIds(state.root.second), [secondary, created]);
    }
    assert.equal(fixture.container.querySelector("textarea"), neighbor);
    assert.equal(neighbor.value, "Unsent neighboring draft");
    assert.equal(useWorkbenchGroupStore.getState().activeGroupId, null);
  } finally { await fixture.close(); }
});

test("session group creates one local draft at the clicked pane and promotes that same view only on binding", async () => {
  resetOwners();
  useWorkbenchGroupStore.getState().splitSessionIntoGroup(V4_PRIMARY_PANE_ID, "right",
    { workspaceScope: remoteScope, sessionId: "remote-session" },
    { workspaceScope: localScope, sessionId: "primary-session" });
  const groupId = useWorkbenchGroupStore.getState().activeGroupId!;
  const group = useWorkbenchGroupStore.getState().groups[groupId]!;
  const secondary = group.focusedPaneId;
  useWorkbenchGroupStore.getState().focusPane(groupId, V4_PRIMARY_PANE_ID);
  const beforeGroup = useWorkbenchGroupStore.getState().groups[groupId];
  const beforeLayout = usePaneLayoutStore.getState().root;
  const fixture = await mount({ ...baseProps, sessionId: "primary-session" });
  try {
    await click(fixture.container, `Down ${secondary}`);
    const paneIds = [...fixture.container.querySelectorAll<HTMLElement>("[data-pane-id]")].map((pane) => pane.dataset.paneId!);
    const draftId = paneIds.find((id) => id !== V4_PRIMARY_PANE_ID && id !== secondary)!;
    assert.ok(draftId);
    const draft = renderedPanes.get(draftId)!;
    assert.deepEqual(draft.binding, { workspaceScope: remoteScope, sessionId: null });
    assert.equal(useWorkbenchGroupStore.getState().groups[groupId], beforeGroup, "splitting does not persist a new session");
    assert.equal(usePaneLayoutStore.getState().root, beforeLayout, "group layout does not enter the draft-layout owner");
    const clickedRect = renderedPanes.get(secondary)!.rect;
    assert.equal(draft.rect.left, clickedRect.left, "the neighboring primary pane is not the split anchor");
    assert.equal(draft.rect.top, `(${clickedRect.top}) + ${clickedRect.height}`, "new draft is below the clicked pane");
    const editor = fixture.container.querySelector(`textarea[aria-label="Draft ${draftId}"]`)! as HTMLTextAreaElement;
    editor.value = "Draft retained until first send";
    await click(fixture.container, `Focus ${V4_PRIMARY_PANE_ID}`);
    await click(fixture.container, `Right ${V4_PRIMARY_PANE_ID}`);
    assert.equal(fixture.container.querySelectorAll("[data-pane-id]").length, 3);
    assert.equal(renderedPanes.get(draftId)!.focused, true, "another split focuses the one pending draft");
    assert.equal(fixture.container.querySelector(`textarea[aria-label="Draft ${draftId}"]`), editor);
    await click(fixture.container, `Bind ${draftId}`);
    const promoted = useWorkbenchGroupStore.getState().groups[groupId]!;
    assert.deepEqual(promoted.panes[draftId], { workspaceScope: remoteScope, sessionId: "created-session" });
    assert.equal(promoted.primaryBinding, group.primaryBinding);
    assert.deepEqual(promoted.panes[secondary], group.panes[secondary]);
    assert.equal(fixture.container.querySelector(`textarea[aria-label="Draft ${draftId}"]`), editor);
    assert.equal(editor.value, "Draft retained until first send");
  } finally { await fixture.close(); }
});

test("host refuses direct split callbacks at capacity and outside editable foreground desktop authority", async () => {
  resetOwners();
  const fixture = await mount();
  try {
    for (const overrides of [{ isDesktop: false }, { foregroundEnabled: false }, { readOnly: true }]) {
      await fixture.render({ ...baseProps, ...overrides });
      assert.equal(fixture.container.querySelectorAll("button").length, 2, "only focus/bind test seams remain");
      const before = usePaneLayoutStore.getState().root;
      await act(async () => renderedPanes.get(V4_PRIMARY_PANE_ID)!.onSplit?.(V4_PRIMARY_PANE_ID, "row", localScope));
      assert.equal(usePaneLayoutStore.getState().root, before);
    }
    taskWindow = true;
    await fixture.render(baseProps);
    const beforeTask = usePaneLayoutStore.getState().root;
    await act(async () => renderedPanes.get(V4_PRIMARY_PANE_ID)!.onSplit?.(V4_PRIMARY_PANE_ID, "row", localScope));
    assert.equal(usePaneLayoutStore.getState().root, beforeTask);
    taskWindow = false;
    await fixture.render(baseProps);
    for (let count = 1; count < 4; count++) await click(fixture.container, `Right ${V4_PRIMARY_PANE_ID}`);
    const beforeFull = usePaneLayoutStore.getState().root;
    assert.equal(fixture.container.querySelectorAll("[data-pane-id]").length, 4);
    assert.equal([...renderedPanes.values()].every((pane) => !pane.canSplit), true);
    await act(async () => renderedPanes.get(V4_PRIMARY_PANE_ID)!.onSplit?.(V4_PRIMARY_PANE_ID, "column", localScope));
    assert.equal(usePaneLayoutStore.getState().root, beforeFull);
  } finally { await fixture.close(); }
});

test("swap across the full-width host boundary keeps the moved pane mounted with its unsent draft", async () => {
  resetOwners();
  usePaneLayoutStore.getState().splitPane(V4_PRIMARY_PANE_ID, "column", localScope, true);
  const bottomId = usePaneLayoutStore.getState().focusedPaneId;
  assert.notEqual(bottomId, V4_PRIMARY_PANE_ID);
  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.append(host);
  const fixture = await mount({ ...baseProps, fullWidthBottomHost: host });
  try {
    const bottomEditor = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="Draft ${bottomId}"]`);
    assert.ok(bottomEditor, "full-width bottom pane renders into the shell host");
    bottomEditor.value = "Unsent draft that must survive the drag";
    const topEditor = fixture.container.querySelector<HTMLTextAreaElement>(
      `textarea[aria-label="Draft ${V4_PRIMARY_PANE_ID}"]`);
    assert.ok(topEditor, "top pane stays in the conversation column");
    await act(async () => renderedPanes.get(bottomId)!.onSwapPane?.(bottomId, V4_PRIMARY_PANE_ID));
    assert.deepEqual(leafPaneIds(usePaneLayoutStore.getState().root), [bottomId, V4_PRIMARY_PANE_ID]);
    assert.equal(
      fixture.container.querySelector(`textarea[aria-label="Draft ${bottomId}"]`), bottomEditor,
      "the moved pane keeps its mounted editor instead of remounting empty");
    assert.equal(bottomEditor.value, "Unsent draft that must survive the drag");
    assert.equal(
      host.querySelector(`textarea[aria-label="Draft ${V4_PRIMARY_PANE_ID}"]`), topEditor,
      "the pane swapped into the bottom also stays mounted");
    await act(async () => renderedPanes.get(V4_PRIMARY_PANE_ID)!.onToggleBottomSpan?.(V4_PRIMARY_PANE_ID));
    assert.equal(
      fixture.container.querySelector(`textarea[aria-label="Draft ${V4_PRIMARY_PANE_ID}"]`), topEditor,
      "toggling the bottom width back to pane-local also keeps the pane mounted");
    assert.equal(bottomEditor.value, "Unsent draft that must survive the drag");
  } finally { await fixture.close(); host.remove(); }
});

test("full-width bottom boundary is reported in the layout phase of the commit that reveals the host (row 1609)", async () => {
  resetOwners();
  usePaneLayoutStore.getState().splitPane(V4_PRIMARY_PANE_ID, "column", localScope, true);
  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.append(host);
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  // The shell sizes its top/bottom containers from the reported boundary.
  // If the report arrives in a passive effect, the first painted frame after
  // Code -> Chat (host null -> host) still has the old sizes: the bottom
  // pane is clipped for a frame, then the layout jumps (row 1609). A later
  // sibling's layout effect runs after the chat area's own layout effects
  // but before paint, so it observes exactly what that frame would paint.
  let reported: number | null | undefined;
  const layoutPhaseReports: Array<number | null | undefined> = [];
  function Recorder() {
    React.useLayoutEffect(() => {
      layoutPhaseReports.push(reported);
    });
    return null;
  }
  const onBoundary = (boundary: number | null) => {
    reported = boundary;
  };
  try {
    await act(async () =>
      root.render(
        <>
          <V4WorkspaceChatArea {...baseProps} fullWidthBottomHost={null} onFullWidthBottomProjectionChange={onBoundary} />
          <Recorder />
        </>,
      ),
    );
    assert.equal(reported, null, "without a host no bottom boundary is projected");
    layoutPhaseReports.length = 0;
    reported = undefined;
    act(() =>
      root.render(
        <>
          <V4WorkspaceChatArea {...baseProps} fullWidthBottomHost={host} onFullWidthBottomProjectionChange={onBoundary} />
          <Recorder />
        </>,
      ),
    );
    assert.ok(
      typeof layoutPhaseReports[0] === "number",
      `the boundary is known before the revealing commit paints (layout phase saw ${String(layoutPhaseReports[0])})`,
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    host.remove();
    resetOwners();
  }
});

test("read-only neighbor refuses direct owner split and focused menu creation without blocking editable pane", async () => {
  resetOwners();
  usePaneLayoutStore.getState().splitPaneWithBinding(V4_PRIMARY_PANE_ID, "right", {
    workspaceScope: remoteScope, sessionId: "read-only-session", readOnly: true,
  });
  const secondary = usePaneLayoutStore.getState().focusedPaneId;
  const fixture = await mount();
  try {
    const before = usePaneLayoutStore.getState().root;
    await act(async () => renderedPanes.get(secondary)!.onSplit?.(secondary, "column", remoteScope));
    assert.equal(usePaneLayoutStore.getState().root, before);
    await act(async () => keyboardHandlers.splitNewSessionRight?.());
    assert.equal(usePaneLayoutStore.getState().root, before, "native menu also follows focused binding authority");
    await click(fixture.container, `Right ${V4_PRIMARY_PANE_ID}`);
    assert.equal(leafPaneIds(usePaneLayoutStore.getState().root).length, 3);
  } finally { await fixture.close(); }
});
