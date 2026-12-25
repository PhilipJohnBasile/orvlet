import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceAreaPlacementControls } from "../src/app-shell/WorkspaceAreaPlacementControls.js";
import { WorkspaceAreaDropLayer } from "../src/app-shell/WorkspaceAreaDropLayer.js";
import type { WorkspaceAreaDragPayload } from "../src/app-shell/workspaceMainPanelPlacement.js";

async function pressKey(element: Element, key: string) {
  await act(async () => element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
}

test("area controls prevent native dragging and retain keyboard placement and read-only guards", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const moves: string[] = [];
  const render = (disabled = false) => <WorkspaceAreaPlacementControls
    workspaceKey="ssh:host-a/project" area="code" disabled={disabled} onMove={(side) => moves.push(side)} />;
  try {
    await act(async () => root.render(render()));
    const handle = container.querySelector<HTMLButtonElement>('[aria-label="Move Code area"]')!;
    const menu = container.querySelector<HTMLButtonElement>('[aria-label="Code area placement"]')!;
    assert.equal(handle.draggable, false);
    const native = new Event("dragstart", { bubbles: true, cancelable: true });
    await act(async () => handle.dispatchEvent(native));
    assert.equal(native.defaultPrevented, true);
    for (const side of ["left", "right"]) {
      await act(async () => menu.focus());
      await pressKey(menu, "Enter");
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (entry) => entry.textContent?.trim() === `Move ${side}`,
      )!;
      assert.ok(item);
      await act(async () => item.focus());
      await pressKey(item, "Enter");
    }
    assert.deepEqual(moves, ["left", "right"]);
    await act(async () => root.render(render(true)));
    assert.equal(handle.disabled, true);
    assert.equal(menu.disabled, true);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

test("the scoped drop preview preserves mounted contents and never accepts native file or task drags", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const payload = { workspaceKey: "ssh:host-a/project", area: "chat" as const };
  let mounted = 0;
  let unmounted = 0;
  function Content() {
    useEffect(() => { mounted++; return () => { unmounted++; }; }, []);
    return <textarea aria-label="Retained area content" defaultValue="unsent draft" />;
  }
  const render = (activeDrag: WorkspaceAreaDragPayload | null) => <WorkspaceAreaDropLayer
    workspaceKey={payload.workspaceKey} activeDrag={activeDrag} preview="right"><Content /></WorkspaceAreaDropLayer>;
  try {
    await act(async () => root.render(render(null)));
    const child = container.querySelector("textarea")!;
    child.value = "retained unsent draft";
    await act(async () => root.render(render({ ...payload, workspaceKey: "ssh:host-b/project" })));
    assert.equal(container.querySelector("[data-workspace-area-drop-overlay]"), null);
    await act(async () => root.render(render(payload)));
    const right = container.querySelector<HTMLElement>('[data-workspace-area-drop-side="right"]')!;
    assert.equal(right.dataset.active, "true");
    for (const kind of ["dragover", "drop"]) {
      const native = new Event(kind, { bubbles: true, cancelable: true });
      await act(async () => right.dispatchEvent(native));
      assert.equal(native.defaultPrevented, false);
    }
    await act(async () => root.render(render(null)));
    assert.ok(container.querySelector("textarea") === child);
    assert.equal(child.value, "retained unsent draft");
    assert.equal(mounted, 1);
    assert.equal(unmounted, 0);
  } finally { await act(async () => root.unmount()); container.remove(); }
});
