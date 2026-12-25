// Run with: pnpm exec tsx --test packages/ui/test/motionBarRow1574.test.tsx
// Mounted MotionBar (specs/editable-motion.md, "Interface") over the real Host motion service:
// create, playback controls and keyboard, scoped edits, stale refusal and reload, undo, export and
// a cancelled save dialog.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { createArtifactStore } from "../../services/src/artifacts/artifactStore.js";
import { withMotion } from "../../services/src/motion/motionService.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { MotionBar } from "../src/design-canvas/MotionBar.js";
import type { ArtifactSidePaneTab } from "../src/artifacts/artifactSidePaneTab.js";

Object.assign(globalThis, { React });
const win = testDom.window as unknown as Window & typeof globalThis;
Object.assign(globalThis, {
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
});

// This file rebinds rAF to jsdom's own (above), whose timers outlive the harness's
// unmount cleanup; closing the window stops them so the test process can exit
// (specs/code-quality-gates.md, "open handles").
after(() => testDom.window.close());

const pause = (ms = 20) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

async function setup(t: test.TestContext, choose: () => Promise<{ status: "chosen"; path: string } | { status: "cancelled" }>) {
  const project = await realpath(await mkdtemp(join(tmpdir(), "orvlet-motion-ui-")));
  t.after(() => rm(project, { recursive: true, force: true }));
  const artifactService = withMotion(createArtifactStore({ rootDir: join(project, "artifacts") }), {
    rootDir: join(project, "motion"),
    isTaskWorkspace: async ({ taskId, workspacePath }) => taskId === "task" && workspacePath === project,
  });
  const platform = { artifacts: { chooseSavePath: choose } } as unknown as IPlatformService;
  const services = { artifactService } as unknown as IServiceAccessor;
  const tab = {
    id: "canvas",
    type: "artifact",
    workspaceKey: project,
    workspacePath: project,
    taskId: "task",
    target: { kind: "design-canvas", title: "Design canvas" },
  } as ArtifactSidePaneTab;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () =>
    root.render(
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <MotionBar tab={tab} />
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>,
    ),
  );
  const q = <T extends Element>(id: string) => container.querySelector(`[data-testid=${id}]`) as T | null;
  const type = async (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
  };
  const click = async (id: string) => {
    await act(async () => q<HTMLButtonElement>(id)!.click());
    await pause(30);
  };
  return { project, artifactService, q, type, click, container };
}

test("create, play, scrub, scene select, keyboard, edit, stale reload, undo and export", async (t) => {
  let chosenPath = "";
  let dialogs = 0;
  const f = await setup(t, async () => {
    dialogs += 1;
    return chosenPath ? { status: "chosen", path: chosenPath } : { status: "cancelled" };
  });
  assert.ok(f.q("motion-bar"));
  assert.equal(f.q("motion-player"), null, "nothing to play before an animation exists");
  await f.click("motion-new");
  await pause(60);
  const frame = () => f.q<SVGElement>("motion-frame")!;
  assert.equal(frame().getAttribute("data-scene-id"), "scene-1");
  assert.equal(f.q("motion-time")!.textContent, "0.00 s / 5.00 s");
  assert.equal(f.q("motion-mute"), null, "no audio controls without an audio track");
  assert.equal(frame().querySelectorAll("rect").length >= 1, true);

  // Scrub and scene selection agree with the frame value.
  const scrub = f.q<HTMLInputElement>("motion-scrub")!;
  await f.type(scrub, "3000");
  assert.equal(frame().getAttribute("data-scene-id"), "scene-2");
  assert.equal(f.q("motion-time")!.textContent, "3.00 s / 5.00 s");
  await f.click("motion-scene-0");
  assert.equal(frame().getAttribute("data-time-ms"), "0");
  assert.equal(f.q("motion-scene-0")!.getAttribute("aria-pressed"), "true");

  // Keyboard: Space plays, Space pauses, ArrowRight steps one frame, Home restarts.
  const player = f.q<HTMLElement>("motion-player")!;
  const key = async (name: string) => act(async () => void player.dispatchEvent(new win.KeyboardEvent("keydown", { key: name, bubbles: true })));
  await key(" ");
  assert.equal(f.q("motion-play")!.textContent, "Pause");
  await key(" ");
  assert.equal(f.q("motion-play")!.textContent, "Play");
  const before = Number(frame().getAttribute("data-time-ms"));
  await key("ArrowRight");
  assert.ok(Math.abs(Number(frame().getAttribute("data-time-ms")) - before - 1000 / 15) < 1e-6);
  await key("Home"); // Restart begins playing from zero.
  assert.equal(f.q("motion-play")!.textContent, "Pause");
  await pause(120);
  assert.ok(Number(frame().getAttribute("data-time-ms")) > 0, "playing advances time");
  await key(" ");

  // A scoped text edit applies to the displayed version only.
  await f.type(f.q<HTMLInputElement>("motion-text")!, "Annual results");
  await f.click("motion-apply-text");
  assert.match(f.q("motion-version")!.textContent!, /Version 2 of 2/);
  const list = await f.artifactService.listMotion!({ taskId: "task", workspacePath: f.project });
  const head = await f.artifactService.readMotion!({ taskId: "task", workspacePath: f.project, docId: list[0]!.docId });
  const title = head.document.scenes[0]!.elements[0]!;
  assert.equal(title.type === "text" && title.text, "Annual results");

  // Another writer advances the head; the UI's next edit is refused as stale and offers Reload.
  await f.artifactService.editMotion!({
    taskId: "task",
    workspacePath: f.project,
    docId: head.docId,
    baseVersionHash: head.versionHash,
    operations: [{ op: "setInput", name: "total", value: 123 }],
  });
  await f.type(f.q<HTMLInputElement>("motion-text")!, "Mine");
  await f.click("motion-apply-text");
  assert.match(f.q("motion-message")!.textContent!, /Motion edit is stale/);
  const afterStale = await f.artifactService.readMotion!({ taskId: "task", workspacePath: f.project, docId: head.docId });
  const stillTitle = afterStale.document.scenes[0]!.elements[0]!;
  assert.equal(stillTitle.type === "text" && stillTitle.text, "Annual results", "a stale edit wrote nothing");
  await f.click("motion-reload");
  assert.match(f.q("motion-version")!.textContent!, /Version 3 of 3/);

  // Undo moves to the previous version without losing history.
  await f.click("motion-undo");
  assert.match(f.q("motion-version")!.textContent!, /Version 2 of 3/);
  assert.equal(f.q<HTMLButtonElement>("motion-redo")!.disabled, false);

  // A cancelled save dialog never reaches the Host.
  await f.click("motion-export");
  assert.equal(dialogs, 1);
  assert.deepEqual((await readdir(f.project)).filter((name) => name.endsWith(".mp4")), []);

  chosenPath = join(f.project, "result.mp4");
  await f.click("motion-export");
  for (let i = 0; i < 100 && !f.q("motion-message")?.textContent?.startsWith("Exported"); i += 1) await pause(50);
  assert.match(f.q("motion-message")!.textContent!, /Exported 75 frames/);
  const bytes = await readFile(chosenPath);
  assert.equal(bytes.toString("latin1", 4, 8), "ftyp");
  assert.match(f.q("motion-version")!.textContent!, /1 export/);
});
