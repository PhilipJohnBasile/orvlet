import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import {
  INITIAL_PANE_LAYOUT,
  MAX_WORKBENCH_PANES,
  V4_PRIMARY_PANE_ID,
  leafPaneIds,
  paneBindingMatchesSession,
  usePaneLayoutStore,
} from "../src/v4/paneLayoutStore.js";
import {
  useWorkbenchGroupStore,
  type WorkbenchSessionBinding,
} from "../src/v4/workbenchGroupStore.js";
import {
  canMoveWorkbenchSessionToRightPane,
  moveWorkbenchSessionToRightPane,
  canPlaceWorkbenchSessionInSplit,
} from "../src/v4/workbenchSessionPlacement.js";

const scope = {
  workspacePath: "/work/project",
  workspaceIdentity: "remote:project",
  remoteSessionId: "connection-one",
};
const binding: WorkbenchSessionBinding = { workspaceScope: scope, sessionId: "task-one" };
const target = { ...scope, sessionId: "task-one" };

beforeEach(() => {
  useWorkbenchGroupStore.getState().resetWorkbenchGroups();
  usePaneLayoutStore.setState(INITIAL_PANE_LAYOUT);
});

test("moving the primary chat transfers its scoped binding to the right and leaves primary unbound", () => {
  const priorGroups = useWorkbenchGroupStore.getState();
  assert.equal(
    canPlaceWorkbenchSessionInSplit(binding, target, { mode: "context-menu", side: "right" }),
    false,
    "sidebar duplicate admission stays blocked",
  );
  assert.equal(canMoveWorkbenchSessionToRightPane(binding, target), true);
  assert.equal(moveWorkbenchSessionToRightPane(binding, target), true);
  const layout = usePaneLayoutStore.getState();
  const [left, right] = leafPaneIds(layout.root);
  assert.equal(left, V4_PRIMARY_PANE_ID);
  assert.ok(right);
  assert.equal(layout.panes[left!], undefined, "the primary has no session binding");
  assert.deepEqual(layout.panes[right!], binding);
  assert.equal(layout.focusedPaneId, right);
  assert.equal(
    Object.values(layout.panes).filter((pane) =>
      paneBindingMatchesSession(pane, scope, target.sessionId),
    ).length,
    1,
    "no duplicate conversation binding",
  );
  assert.equal(
    useWorkbenchGroupStore.getState(),
    priorGroups,
    "moving does not create or alter a session group",
  );
  assert.equal(
    moveWorkbenchSessionToRightPane(binding, target),
    false,
    "repeated move cannot duplicate the chat",
  );
});

test("stale task, workspace and remote connection routes, drafts and read-only bindings cannot move", () => {
  const initial = usePaneLayoutStore.getState();
  for (const [source, request] of [
    [null, target],
    [{ ...binding, readOnly: true }, target],
    [binding, { ...target, sessionId: "another-task" }],
    [binding, { ...target, workspaceIdentity: "remote:other-host" }],
    [binding, { ...target, remoteSessionId: "connection-two" }],
    [binding, { ...target, sessionId: "" }],
  ] as const) {
    assert.equal(canMoveWorkbenchSessionToRightPane(source, request), false);
    assert.equal(moveWorkbenchSessionToRightPane(source, request), false);
    assert.equal(usePaneLayoutStore.getState(), initial);
  }
});

test("moving preserves unrelated panes and respects full layouts and persistent groups", () => {
  const layout = usePaneLayoutStore.getState();
  layout.splitPaneWithBinding(V4_PRIMARY_PANE_ID, "down", {
    workspaceScope: scope,
    sessionId: "unrelated",
  });
  const otherId = usePaneLayoutStore.getState().focusedPaneId;
  const otherBinding = usePaneLayoutStore.getState().panes[otherId];
  usePaneLayoutStore.getState().focusPane(V4_PRIMARY_PANE_ID);
  assert.equal(moveWorkbenchSessionToRightPane(binding, target), true);
  assert.equal(usePaneLayoutStore.getState().panes[otherId], otherBinding);

  usePaneLayoutStore.setState(INITIAL_PANE_LAYOUT);
  for (let i = 1; i < MAX_WORKBENCH_PANES; i++) {
    usePaneLayoutStore.getState().splitPane(V4_PRIMARY_PANE_ID, "row", scope);
  }
  usePaneLayoutStore.getState().focusPane(V4_PRIMARY_PANE_ID);
  const full = usePaneLayoutStore.getState();
  assert.equal(moveWorkbenchSessionToRightPane(binding, target), false);
  assert.equal(usePaneLayoutStore.getState(), full);

  usePaneLayoutStore.setState(INITIAL_PANE_LAYOUT);
  useWorkbenchGroupStore
    .getState()
    .splitSessionIntoGroup(
      V4_PRIMARY_PANE_ID,
      "right",
      { workspaceScope: scope, sessionId: "other" },
      binding,
    );
  const groupState = useWorkbenchGroupStore.getState();
  assert.ok(groupState.activeGroupId);
  assert.equal(moveWorkbenchSessionToRightPane(binding, target), false);
  assert.equal(useWorkbenchGroupStore.getState(), groupState);
  assert.equal(usePaneLayoutStore.getState().root.type, "leaf");
});
