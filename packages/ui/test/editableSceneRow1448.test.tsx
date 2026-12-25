import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { EditableScenePanel } from "../src/file-editor/EditableScenePanel.js";
import { useEditableSceneExport } from "../src/file-editor/useEditableSceneExport.js";
import { useFileEditorDraftStore, isDraftDirty } from "../src/lib/fileEditor.js";
import {
  sceneSvg,
  sceneJson,
  starterEditableScene,
  parseEditableScene,
} from "@orvlet/shared/editable-scene";
import type { ArtifactSidePaneTab } from "../src/artifacts/artifactSidePaneTab.js";
Object.assign(globalThis, { React });

async function mount(t: test.TestContext, element: React.ReactNode) {
  const container = testDom.window.document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () => root.render(element));
  return { root, container };
}
function input(element: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}
for (const format of ["scene.svg", "excalidraw"])
  test(`mounted ${format} object controls change the sole draft and preserve identity/group`, async (t) => {
    const key = `row1448-${format}`;
    const initial =
      format === "excalidraw"
        ? sceneJson(starterEditableScene())
        : sceneSvg(starterEditableScene());
    useFileEditorDraftStore
      .getState()
      .load(key, initial, { sha256: "a".repeat(64), size: initial.length, mtimeMs: 0 }, true);
    t.after(async () => {
      await act(async () => useFileEditorDraftStore.getState().discard(key));
    });
    function Panel() {
      const draft = useFileEditorDraftStore((state) => state.drafts[key]);
      if (!draft) return null;
      return (
        <EditableScenePanel
          fileName={`scene.${format}`}
          text={draft.text}
          onChange={(text) => useFileEditorDraftStore.getState().setText(key, text)}
        />
      );
    }
    const { container } = await mount(t, <Panel />);
    const select = container.querySelector<HTMLButtonElement>("[aria-label='Scene object']")!;
    testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
    await act(async () =>
      select.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
    );
    const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (candidate) => candidate.textContent?.trim() === "example-text · text",
    )!;
    await act(async () => option.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await act(async () =>
      input(
        container.querySelector<HTMLInputElement>("[aria-label='Object text']")!,
        "Object edit after reopen",
      ),
    );
    await act(async () =>
      input(container.querySelector<HTMLInputElement>("[aria-label='Object x']")!, "88"),
    );
    const draft = useFileEditorDraftStore.getState().drafts[key]!;
    assert.equal(isDraftDirty(draft), true);
    const scene = parseEditableScene(draft.text);
    assert.equal(scene.elements[1]!.text, "Object edit after reopen");
    assert.equal(scene.elements[1]!.x, 88);
    assert.equal(scene.elements[1]!.id, "example-text");
    assert.deepEqual(scene.elements[1]!.groupIds, ["example-group"]);
  });
test("unsupported scene controls refuse without modifying source", async (t) => {
  let changes = 0;
  const { container } = await mount(
    t,
    <EditableScenePanel fileName="scene.scene.svg" text="<svg/>" onChange={() => changes++} />,
  );
  assert.match(container.textContent!, /not a supported editable scene/);
  assert.equal(changes, 0);
});
for (const kind of ["version", "task", "owner", "unmount"] as const)
  test(`export capture refuses ${kind} replacement while destination is pending`, async (t) => {
    let guard!: () => boolean | Promise<boolean>;
    let release!: () => void;
    let writes = 0;
    const tab = {
      taskId: "task",
      workspacePath: "/project",
      target: { kind: "design-canvas" },
    } as ArtifactSidePaneTab;
    const service = {
      prepareSceneExport: async (params: object) => ({
        ...params,
        path: "/project/design/scene.scene.svg",
        data: sceneJson(starterEditableScene()),
      }),
    };
    const services = { artifactService: service } as unknown as IServiceAccessor;
    const platform = {
      saveFileGuarded: async (_request: unknown, isCurrent: () => boolean | Promise<boolean>) => {
        guard = isCurrent;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        if (await guard()) {
          writes++;
          return { success: true };
        }
        return { success: false, error: "stale_scene" };
      },
    } as unknown as IPlatformService;
    let save!: () => Promise<void>;
    function Export({ changed = false }: { changed?: boolean }) {
      const result = useEditableSceneExport(
        changed && kind === "task" ? { ...tab, taskId: "other" } : tab,
        "/project/design/scene.scene.svg",
        "a".repeat(24),
        changed && kind === "version" ? "c".repeat(64) : "b".repeat(64),
        true,
      );
      save = result.save;
      return <button onClick={() => void save()}>Save</button>;
    }
    const render = (changed = false) => (
      <PlatformProvider platform={platform}>
        <ServiceProvider
          services={
            changed && kind === "owner"
              ? ({ artifactService: { ...service } } as unknown as IServiceAccessor)
              : services
          }
        >
          <TabStoreProvider>
            <Export changed={changed} />
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>
    );
    const { root } = await mount(t, render());
    let pending!: Promise<void>;
    await act(async () => {
      pending = save();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(typeof guard, "function");
    await act(async () => root.render(kind === "unmount" ? null : render(true)));
    await act(async () => {
      release();
      await pending;
    });
    assert.equal(writes, 0);
  });

test("invalid style edits preserve the current supported draft and show refusal", async (t) => {
  const original = sceneSvg(starterEditableScene());
  let text = original;
  function Panel() {
    const [value, setValue] = React.useState(original);
    return (
      <EditableScenePanel
        text={value}
        fileName="scene.scene.svg"
        onChange={(next) => {
          text = next;
          setValue(next);
        }}
      />
    );
  }
  const { container } = await mount(t, <Panel />);
  for (const color of ["#12345", "#1234567"]) {
    await act(async () =>
      input(container.querySelector<HTMLInputElement>("[aria-label='Object fill']")!, color),
    );
    assert.equal(text, original);
    assert.match(container.querySelector("[role=alert]")!.textContent!, /scene was preserved/);
  }
  await act(async () =>
    input(container.querySelector<HTMLInputElement>("[aria-label='Object fill']")!, "#123456"),
  );
  assert.equal(parseEditableScene(text).elements[0]!.backgroundColor, "#123456");
  assert.equal(container.querySelector("[role=alert]"), null);
});

test("a valid JSON scene whose SVG projection exceeds the budget is a readable refusal", async (t) => {
  const scene = starterEditableScene();
  scene.elements = Array.from({ length: 128 }, (_, i) => ({
    ...scene.elements[1]!,
    id: `escaped-${i}`,
    text: "&".repeat(4_000),
    originalText: "&".repeat(4_000),
  }));
  let changes = 0;
  const source = sceneJson(scene);
  const { container } = await mount(
    t,
    <EditableScenePanel text={source} fileName="oversized.excalidraw" onChange={() => changes++} />,
  );
  assert.match(container.textContent!, /not a supported editable scene/);
  assert.equal(changes, 0);
  assert.equal(container.querySelector("input"), null);
});
