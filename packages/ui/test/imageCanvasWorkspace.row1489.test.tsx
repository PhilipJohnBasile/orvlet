// Row 1489: the mounted image workspace history, Undo, Redo, lost-source and design messages.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { EngineImageEntry, ImageDesign, ImageEditRecord, ImageWorkspaceRequest, ImageWorkspaceResult, IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ImagesTab } from "../src/settings/model-library/ImagesTab.js";
const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });

const A = "image-20261013-100000-aaaaaaaa.png";
const B = "image-20261013-100100-bbbbbbbb.png";
const C = "image-20261013-100200-cccccccc.png";
const entry = (id: string, prompt: string, createdAt: number): EngineImageEntry => ({ id, createdAt, bytes: 10, width: 512, height: 512, prompt });
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Harness { requests: ImageWorkspaceRequest[]; edits: ImageEditRecord[]; designs: ImageDesign[] }

async function mount(t: test.TestContext, gallery: EngineImageEntry[], harness: Harness) {
  const platform = {
    listEngineImages: async () => ({ ok: true, images: gallery }),
    readEngineImage: async () => ({ ok: true, dataUrl: "data:image/png;base64,iVBORw0KGgo=" }),
    generateEngineImage: async () => ({ ok: false, message: "unused" }),
    engineImageWorkspace: async (request: ImageWorkspaceRequest): Promise<ImageWorkspaceResult> => {
      harness.requests.push(request);
      const present = new Set(gallery.map((image) => image.id));
      if (request.op === "undo") {
        const target = harness.edits.find((edit) => edit.imageId === request.imageId && !edit.undone);
        if (!target) return { ok: false, message: "That image has no edit to undo." };
        if (!present.has(target.parentImageId)) return { ok: false, message: "The source image of this edit is no longer in the gallery, so the edit cannot be undone." };
        harness.edits = harness.edits.map((edit) => (edit.id === target.id ? { ...edit, undone: true } : edit));
      }
      if (request.op === "redo") harness.edits = harness.edits.map((edit) => (edit.imageId === request.imageId ? { ...edit, undone: false } : edit));
      const named = new Set(harness.edits.flatMap((edit) => [edit.imageId, edit.parentImageId, ...(edit.referenceIds ?? [])]));
      return { ok: true, edits: harness.edits, designs: harness.designs, missingImageIds: [...named].filter((id) => !present.has(id)) };
    },
  } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={platform}>
    <ImagesTab imageModel="segmind/tiny-sd" onOpenLibrary={() => {}} />
  </PlatformProvider></OrvletIntlProvider>));
  await flush();
}
async function openCanvas(id: string) {
  const button = document.querySelector<HTMLButtonElement>(`[data-testid="images-gallery-card"][data-image-id="${id}"] [data-testid="images-gallery-edit"]`);
  assert.ok(button, `Edit… on ${id}`);
  await act(async () => button.click());
  await flush();
}
const text = (selector: string) => document.querySelector(selector)?.textContent ?? "";

test("history lists the lineage, Undo reopens the source, Redo restores the result", async (t) => {
  const harness: Harness = {
    requests: [], designs: [],
    edits: [{ id: uuid(1), imageId: B, parentImageId: A, createdAt: 1000, prompt: "a red door", regionNote: "paint the door", sketch: true }],
  };
  await mount(t, [entry(B, "a red door", 2), entry(A, "a house", 1)], harness);
  await openCanvas(B);
  const versions = [...document.querySelectorAll('[data-testid="image-workspace-version"]')];
  assert.deepEqual(versions.map((node) => node.getAttribute("data-image-id")), [B, A]);
  assert.match(versions[0]!.textContent ?? "", /paint the door/u);
  assert.match(versions[0]!.textContent ?? "", /sketch/u);
  assert.match(versions[1]!.textContent ?? "", /original/u);

  const undo = document.querySelector<HTMLButtonElement>('[data-testid="image-workspace-undo"]');
  assert.ok(undo);
  await act(async () => undo.click());
  await flush();
  assert.deepEqual(harness.requests.filter((request) => request.op === "undo"), [{ op: "undo", imageId: B }]);
  // The editor reopened on the source: its history is the original alone and offers Redo.
  const reopened = [...document.querySelectorAll('[data-testid="image-workspace-version"]')];
  assert.deepEqual(reopened.map((node) => node.getAttribute("data-image-id")), [A]);
  const redo = document.querySelector<HTMLButtonElement>('[data-testid="image-workspace-redo"]');
  assert.ok(redo, "Redo is offered on the source");
  assert.match(redo.textContent ?? "", /paint the door/u);
  await act(async () => redo.click());
  await flush();
  assert.deepEqual(harness.requests.filter((request) => request.op === "redo"), [{ op: "redo", imageId: B }]);
  assert.deepEqual([...document.querySelectorAll('[data-testid="image-workspace-version"]')].map((node) => node.getAttribute("data-image-id")), [B, A]);
});

test("a lost source image is shown and its edit cannot be undone", async (t) => {
  const harness: Harness = { requests: [], designs: [], edits: [{ id: uuid(2), imageId: C, parentImageId: A, createdAt: 1, prompt: "a boat" }] };
  await mount(t, [entry(C, "a boat", 2)], harness);
  await openCanvas(C);
  assert.match(text('[data-testid="image-workspace-missing"]'), /No longer in the gallery/u);
  const undo = document.querySelector<HTMLButtonElement>('[data-testid="image-workspace-undo"]');
  assert.ok(undo);
  await act(async () => undo.click());
  await flush();
  assert.match(text('[data-testid="image-workspace-message"]'), /no longer in the gallery/u);
  assert.deepEqual(harness.requests.filter((request) => request.op === "undo"), [], "Main was not asked when the source is known to be gone");
});

test("the editor offers saved designs and regions with comments and references", async (t) => {
  const design: ImageDesign = {
    id: uuid(7), name: "Sky swap", updatedAt: 1, prompt: "a dusk sky", strength: 0.9,
    regions: [{ note: "orange clouds", strokes: [{ size: 0.1, points: [{ x: 0.1, y: 0.1 }] }], referenceId: C }],
    sketch: [],
  };
  const harness: Harness = { requests: [], edits: [], designs: [design] };
  await mount(t, [entry(A, "a house", 1)], harness);
  await openCanvas(A);
  const select = document.querySelector<HTMLButtonElement>('[data-testid="image-canvas-design-select"]');
  assert.ok(select);
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  await act(async () =>
    select.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
  );
  assert.equal(document.querySelectorAll('[role="option"]').length, 2);
  assert.ok(document.querySelector('[data-testid="image-canvas-sketch"]'));
  assert.equal(document.querySelectorAll('[data-testid="image-canvas-region"]').length, 1);
  // jsdom never decodes the image, so applying a design is covered by the desktop acceptance run.
  assert.ok(document.querySelector('[data-testid="image-canvas-add-region"]'));
  assert.ok(document.querySelector('[data-testid="image-canvas-region-reference"]'));
});
