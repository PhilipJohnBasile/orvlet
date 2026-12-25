// Mounted gallery wiring of the Images panel canvas (row 1283). jsdom has no 2D canvas or image
// decoding, so painting and filling are covered by the pure helper tests and the Electron acceptance.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { EngineImageEntry, IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ImagesTab } from "../src/settings/model-library/ImagesTab.js";
const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
const image: EngineImageEntry = { id: "image-20261010-120000-0123abcd.png", createdAt: 1, bytes: 10, width: 512, height: 512, prompt: "a table" };

async function mount(t: test.TestContext, imageModel: string | undefined, reads: string[]) {
  const platform = {
    listEngineImages: async () => ({ ok: true, images: [image] }),
    readEngineImage: async (id: string) => { reads.push(id); return { ok: true, dataUrl: "data:image/png;base64,iVBOR" }; },
    generateEngineImage: async () => ({ ok: false, message: "unused" }),
  } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={platform}>
    <ImagesTab imageModel={imageModel} onOpenLibrary={() => {}} />
  </PlatformProvider></OrvletIntlProvider>));
  await flush();
}

test("a gallery image opens in the canvas with brush, margins and Fill", async (t) => {
  const reads: string[] = [];
  await mount(t, "segmind/tiny-sd", reads);
  const edit = document.querySelector<HTMLButtonElement>('[data-testid="images-gallery-edit"]');
  assert.ok(edit, "Edit… is offered when an image model is chosen");
  await act(async () => edit.click());
  await flush();
  const editor = document.querySelector('[data-testid="image-canvas-editor"]');
  assert.ok(editor);
  for (const id of ["image-canvas-brush", "image-canvas-erase", "image-canvas-brush-size", "image-canvas-undo", "image-canvas-clear",
    "image-canvas-invert", "image-canvas-extend-left", "image-canvas-extend-right", "image-canvas-extend-top", "image-canvas-extend-bottom"]) {
    assert.ok(document.querySelector(`[data-testid="${id}"]`), id);
  }
  const prompt = document.querySelector<HTMLTextAreaElement>('[data-testid="image-canvas-prompt"]');
  assert.equal(prompt?.value, "a table", "the image's prompt is the starting fill prompt");
  assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="image-canvas-fill"]')?.disabled, true, "Fill waits for the decoded image");
  assert.ok(reads.filter((id) => id === image.id).length >= 2, "the canvas reads the gallery image through Main");
});

test("without an image model the gallery offers no canvas", async (t) => {
  await mount(t, undefined, []);
  assert.equal(document.querySelector('[data-testid="images-gallery-edit"]'), null);
});
