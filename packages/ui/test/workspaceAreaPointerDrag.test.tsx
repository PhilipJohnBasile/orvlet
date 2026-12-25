import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceAreaPlacementControls } from "../src/app-shell/WorkspaceAreaPlacementControls.js";
import { WorkspaceAreaDropLayer } from "../src/app-shell/WorkspaceAreaDropLayer.js";
import { useWorkspaceAreaPointerDrag } from "../src/app-shell/useWorkspaceAreaPointerDrag.js";
import { resolveWorkspaceAreaDropSide, type WorkspaceArea } from "../src/app-shell/workspaceMainPanelPlacement.js";

const bounds = { left: 100, top: 80, width: 800, height: 500 };
test("area hit testing uses current finite bounds and refuses release outside the workspace", () => {
  assert.equal(resolveWorkspaceAreaDropSide(bounds, 100, 80), "left");
  assert.equal(resolveWorkspaceAreaDropSide(bounds, 500, 330), "right");
  assert.equal(resolveWorkspaceAreaDropSide(bounds, 900, 580), "right");
  for (const [x, y] of [[99, 80], [901, 100], [300, 79], [300, 581], [NaN, 100]]) {
    assert.equal(resolveWorkspaceAreaDropSide(bounds, x!, y!), null);
  }
  assert.equal(resolveWorkspaceAreaDropSide({ ...bounds, width: 0 }, 100, 100), null);
});

async function pointer(target: EventTarget, type: string, x: number, y: number, pointerId = 1, button = 0, isPrimary = true) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button });
  Object.defineProperties(event, { pointerId: { value: pointerId }, isPrimary: { value: isPrimary } });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}

async function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const moves: string[] = [];
  const captured = new Set<number>();
  let captures = 0;
  let releases = 0;
  function Harness({ workspaceKey = "remote-a:/project", disabled = false, showCode = true }: {
    workspaceKey?: string; disabled?: boolean; showCode?: boolean;
  }) {
    const drag = useWorkspaceAreaPointerDrag({ workspaceKey, disabled, onMove: (area, side) => moves.push(`${area}:${side}`) });
    return <>
      {(["code", "chat"] as const).filter((area) => area !== "code" || showCode).map((area) =>
        <WorkspaceAreaPlacementControls key={area} workspaceKey={workspaceKey} area={area} disabled={disabled}
          onMove={(side) => moves.push(`${area}:${side}`)} onAreaPointerDown={(event) => drag.start(area, event)} />)}
      <WorkspaceAreaDropLayer workspaceKey={workspaceKey} activeDrag={drag.activeDrag} preview={drag.preview} targetRef={drag.targetRef}>
        <textarea aria-label="Preserved draft" defaultValue="unsent" />
      </WorkspaceAreaDropLayer>
    </>;
  }
  const render = async (props: React.ComponentProps<typeof Harness> = {}) => {
    await act(async () => root.render(<Harness {...props} />));
    const layer = container.querySelector<HTMLElement>("[data-workspace-area-drop-layer]")!;
    layer.getBoundingClientRect = () => ({ ...bounds, right: 900, bottom: 580, x: 100, y: 80, toJSON: () => bounds });
    for (const button of container.querySelectorAll<HTMLButtonElement>("button")) {
      button.setPointerCapture = (id) => { captures++; captured.add(id); };
      button.hasPointerCapture = (id) => captured.has(id);
      button.releasePointerCapture = (id) => { releases++; captured.delete(id); };
    }
  };
  await render();
  return {
    container, moves, render, captured, captures: () => captures, releases: () => releases,
    grip: (area: WorkspaceArea) => container.querySelector<HTMLButtonElement>(`[aria-label="Move ${area === "code" ? "Code" : "Chat"} area"]`)!,
    preview: () => container.querySelector<HTMLElement>('[data-workspace-area-drop-side][data-active="true"]')?.dataset.workspaceAreaDropSide,
    close: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

test("real area grips activate after8px, capture one pointer, preview both destinations and commit once without native drag", async () => {
  const m = await mount();
  try {
    const draft = m.container.querySelector("textarea")!;
    for (const area of ["code", "chat"] as const) {
      for (const side of ["left", "right"] as const) {
        const grip = m.grip(area);
        assert.equal(grip.draggable, false);
        await pointer(grip, "pointerdown", 120, 60);
        assert.ok(document.activeElement === grip, "grip receives focus without scrolling");
        assert.equal(m.captured.has(1), true);
        await pointer(document, "pointermove", 124, 63);
        assert.equal(m.container.querySelector("[data-workspace-area-drop-overlay]"), null);
        const x = side === "left" ? 300 : 750;
        await pointer(document, "pointermove", x, 200);
        assert.equal(m.preview(), side);
        await pointer(grip, "pointerdown", 120, 60, 9, 0, false);
        await pointer(grip, "pointerdown", 120, 60, 9, 2);
        assert.equal(m.preview(), side, "rejected pointer presses must not cancel the admitted gesture");
        await pointer(document, "pointerup", x, 200, 9);
        assert.equal(m.preview(), side, "another pointer cannot finish the gesture");
        await pointer(document, "pointerup", x, 200);
        assert.equal(m.moves.at(-1), `${area}:${side}`);
        assert.equal(m.preview(), undefined);
        assert.ok(document.activeElement === grip, "drop retains grip focus");
        assert.equal(m.captured.size, 0);
        await pointer(document, "pointerup", x, 200);
      }
    }
    assert.deepEqual(m.moves, ["code:left", "code:right", "chat:left", "chat:right"]);
    assert.equal(m.captures(), 4);
    assert.equal(m.releases(), 4);
    assert.ok(m.container.querySelector("textarea") === draft);
    assert.equal(draft.value, "unsent");
  } finally { await m.close(); }
});

test("outside release, Escape, pointer cancellation, lost capture and blur cancel without a placement", async () => {
  const m = await mount();
  try {
    for (const cancel of ["outside", "escape", "pointercancel", "lostpointercapture", "blur"]) {
      const grip = m.grip("code");
      await pointer(grip, "pointerdown", 120, 60);
      await pointer(document, "pointermove", 700, 200);
      if (cancel === "outside") await pointer(document, "pointerup", 20, 20);
      else if (cancel === "escape") await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      else if (cancel === "blur") await act(async () => { window.dispatchEvent(new Event("blur")); });
      else await pointer(cancel === "lostpointercapture" ? grip : document, cancel, 700, 200);
      assert.equal(m.preview(), undefined, cancel);
      assert.equal(m.captured.size, 0, cancel);
      await pointer(document, "pointerup", 700, 200);
    }
    assert.deepEqual(m.moves, []);
  } finally { await m.close(); }
});

test("read-only, nonprimary/right pointers, scope changes and source unmount cannot commit; stale grip cleanup cannot cancel a newer gesture", async () => {
  const m = await mount();
  try {
    for (const [button, primary] of [[2, true], [0, false]] as const) {
      await pointer(m.grip("code"), "pointerdown", 120, 60, 1, button, primary);
      await pointer(document, "pointermove", 700, 200);
      assert.equal(m.preview(), undefined);
    }
    await m.render({ disabled: true });
    await pointer(m.grip("code"), "pointerdown", 120, 60);
    assert.equal(m.captures(), 0);
    for (const props of [{ disabled: true }, { workspaceKey: "remote-b:/project" }, { showCode: false }]) {
      await m.render();
      await pointer(m.grip("code"), "pointerdown", 120, 60);
      await pointer(document, "pointermove", 700, 200);
      await m.render(props);
      assert.equal(m.preview(), undefined);
      await pointer(document, "pointerup", 700, 200);
    }
    assert.deepEqual(m.moves, []);
    await m.render();
    await pointer(m.grip("code"), "pointerdown", 120, 60, 1);
    await pointer(document, "pointermove", 700, 200, 1);
    await pointer(m.grip("chat"), "pointerdown", 120, 60, 2);
    await pointer(document, "pointermove", 300, 200, 2);
    await m.render({ showCode: false });
    assert.equal(m.preview(), "left", "unmount cleanup from the old Code grip cannot clear the Chat gesture");
    await pointer(document, "pointerup", 300, 200, 2);
    assert.deepEqual(m.moves, ["chat:left"]);
    await pointer(m.grip("chat"), "pointerdown", 120, 60, 3);
    await pointer(document, "pointermove", 700, 200, 3);
  } finally { await m.close(); }
  assert.equal(m.captured.size, 0);
  await pointer(document, "pointerup", 700, 200, 3);
  assert.deepEqual(m.moves, ["chat:left"], "unmounted hook removed its document handlers");
  assert.ok(testDom.window.document.body);
});
