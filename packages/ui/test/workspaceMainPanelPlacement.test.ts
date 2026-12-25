import assert from "node:assert/strict";
import test from "node:test";
import {
  createCodePresentation,
  hasWorkspaceAreaDragType,
  placeCodePresentationArea,
  promoteCodePresentation,
  readWorkspaceAreaDragPayload,
  resolveCodePresentation,
  revealCodePresentationChat,
  WORKSPACE_AREA_DRAG_MIME,
  writeWorkspaceAreaDragPayload,
} from "../src/app-shell/workspaceMainPanelPlacement.js";

test("Code captures draft owner separately from the active task and retains both when chat opens", () => {
  for (const [ownerTaskId, activeTaskId] of [
    [null, null],
    ["draft-session", null],
    ["task-a", "task-a"],
  ] as const) {
    const code = Object.freeze(
      createCodePresentation("ssh:host-a/project", ownerTaskId, activeTaskId),
    );
    assert.deepEqual(code, {
      workspaceKey: "ssh:host-a/project",
      ownerTaskId,
      activeTaskId,
      chatVisible: false,
      dock: "left",
    });
    const together = revealCodePresentationChat(code, code.workspaceKey)!;
    assert.equal(together.ownerTaskId, ownerTaskId);
    assert.equal(together.activeTaskId, activeTaskId);
    assert.equal(together.chatVisible, true);
    assert.equal(together.dock, "left");
    assert.equal(code.chatVisible, false);
    assert.equal(revealCodePresentationChat(together, code.workspaceKey), together);
  }
});

test("Code presentation never matches another remote identity sharing a project path", () => {
  const code = createCodePresentation("ssh:host-a/project", "task-a", "task-a");
  assert.equal(
    resolveCodePresentation(code, { workspaceKey: code.workspaceKey, workspaceMainView: "chat" }),
    code,
  );
  for (const workspaceKey of ["ssh:host-b/project", "/project"]) {
    assert.equal(resolveCodePresentation(code, { workspaceKey, workspaceMainView: "chat" }), null);
    assert.equal(revealCodePresentationChat(code, workspaceKey), null);
    assert.equal(placeCodePresentationArea(code, workspaceKey, "code", "right"), null);
  }
  assert.equal(
    resolveCodePresentation(code, { workspaceKey: code.workspaceKey, workspaceMainView: "rooms" }),
    null,
  );
  assert.equal(
    resolveCodePresentation(null, { workspaceKey: code.workspaceKey, workspaceMainView: "chat" }),
    null,
  );
  assert.equal(revealCodePresentationChat(null, code.workspaceKey), null);
  assert.equal(placeCodePresentationArea(null, code.workspaceKey, "chat", "left"), null);
});

test("persisting the captured draft promotes only its exact workspace and owner", () => {
  const draft = Object.freeze(createCodePresentation("ssh:host-a/project", "draft-b", null));
  const promoted = promoteCodePresentation(draft, draft.workspaceKey, "draft-b")!;
  assert.deepEqual(promoted, { ...draft, activeTaskId: "draft-b" });
  assert.equal(draft.activeTaskId, null);
  assert.equal(promoteCodePresentation(promoted, draft.workspaceKey, "draft-b"), promoted);
  assert.equal(promoteCodePresentation(draft, draft.workspaceKey, "task-a"), draft);
  assert.equal(promoteCodePresentation(draft, draft.workspaceKey, null), draft);
  assert.equal(promoteCodePresentation(draft, "ssh:host-b/project", "draft-b"), draft);
  const empty = createCodePresentation(draft.workspaceKey, null, null);
  assert.equal(promoteCodePresentation(empty, draft.workspaceKey, "task-a"), empty);
  assert.equal(promoteCodePresentation(null, draft.workspaceKey, "draft-b"), null);
});

test("moving either whole area reveals chat and preserves captured task ownership", () => {
  const code = Object.freeze(createCodePresentation("/project", "draft-session", null));
  for (const [area, side, dock] of [
    ["code", "left", "left"],
    ["code", "right", "right"],
    ["chat", "left", "right"],
    ["chat", "right", "left"],
  ] as const) {
    const moved = placeCodePresentationArea(code, code.workspaceKey, area, side)!;
    assert.deepEqual(moved, { ...code, chatVisible: true, dock });
    assert.equal(placeCodePresentationArea(moved, code.workspaceKey, area, side), moved);
  }
  assert.equal(code.chatVisible, false);
  assert.equal(code.dock, "left");
});

function transfer(raw: string, types = [WORKSPACE_AREA_DRAG_MIME]) {
  return { types, getData: () => raw };
}

test("area drag payload requires its private MIME, complete workspace identity and valid area", () => {
  const payload = { workspaceKey: "ssh:host-a/project", area: "code" as const };
  const data = new Map<string, string>();
  assert.equal(
    writeWorkspaceAreaDragPayload({ setData: (type, value) => data.set(type, value) }, payload),
    true,
  );
  assert.deepEqual([...data.keys()], [WORKSPACE_AREA_DRAG_MIME]);
  const written = data.get(WORKSPACE_AREA_DRAG_MIME)!;
  assert.deepEqual(readWorkspaceAreaDragPayload(transfer(written), payload.workspaceKey), payload);
  assert.equal(readWorkspaceAreaDragPayload(transfer(written), "ssh:host-b/project"), null);
  assert.equal(readWorkspaceAreaDragPayload(transfer(written), "/project"), null);
  assert.equal(
    readWorkspaceAreaDragPayload(transfer(written, ["text/plain"]), payload.workspaceKey),
    null,
  );
  for (const raw of [
    "",
    "invalid",
    "null",
    "[]",
    "{}",
    JSON.stringify({ ...payload, area: "terminal" }),
    JSON.stringify({ ...payload, workspaceKey: 42 }),
  ]) {
    assert.equal(readWorkspaceAreaDragPayload(transfer(raw), payload.workspaceKey), null);
  }
  assert.equal(hasWorkspaceAreaDragType(transfer("")), true);
  assert.equal(
    readWorkspaceAreaDragPayload(transfer(""), payload.workspaceKey),
    null,
    "protected dragover bytes do not become an accepted payload",
  );
  assert.equal(
    writeWorkspaceAreaDragPayload(
      {
        setData: () => {
          throw new Error("unavailable");
        },
      },
      payload,
    ),
    false,
  );
  assert.equal(
    writeWorkspaceAreaDragPayload(
      { setData: () => assert.fail("invalid payload must not write") },
      { ...payload, workspaceKey: " " },
    ),
    false,
  );
});
