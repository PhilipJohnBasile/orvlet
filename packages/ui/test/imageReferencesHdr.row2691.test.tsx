// Row 2691 (specs/hdr-image-conversion.md): the mounted Images panel selects HDR output and up to
// four reference images, and both choices reach the generation request unchanged.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { EngineImageGenerateRequest, EngineImageOptions, IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ImagesTab } from "../src/settings/model-library/ImagesTab.js";

const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
async function input(selector: string, value: string) {
  const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector); assert.ok(element, selector);
  const prototype = element.tagName === "TEXTAREA" ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}
async function click(selector: string) {
  const button = document.querySelector<HTMLButtonElement | HTMLInputElement>(selector); assert.ok(button, selector);
  await act(async () => button.click()); await flush();
}
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;

const OPTIONS: EngineImageOptions = {
  family: "stable-diffusion", familyName: "Stable Diffusion", nativeWidth: 512, nativeHeight: 512, sizeMultiple: 64,
  minSide: 256, maxSide: 4096, maxPixels: 4096 * 4096, maxImages: 2, defaultSteps: 25, maxSteps: 100,
  guidance: true, negativePrompt: true, editing: true, editingReason: null, control: true,
};
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function mount(t: test.TestContext) {
  const requests: EngineImageGenerateRequest[] = [];
  const platform = {
    listEngineImages: async () => ({ ok: true, images: [] }),
    generateEngineImage: async (request: EngineImageGenerateRequest) => {
      requests.push(structuredClone(request));
      return {
        ok: true as const, model: "orvlet/sd15", seconds: 2,
        images: [{ id: "image-20261102-120000-0123abcd", createdAt: 1, bytes: 9, width: 512, height: 512, hdr: { peakNits: 800 } }],
      };
    },
    pickEngineImageReferences: async () => ({
      ok: true as const,
      references: [
        { imageId: "6f4d3c2b-1a09-4e8d-9c7b-6a5f4e3d2c1b", name: "shot-a.png", width: 512, height: 512, dataUrl: PNG },
        { imageId: "7f4d3c2b-1a09-4e8d-9c7b-6a5f4e3d2c1c", name: "shot-b.png", width: 512, height: 512, dataUrl: PNG },
      ],
    }),
  } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={platform}>
    <ImagesTab imageModel="orvlet/sd15" imageOptions={OPTIONS} libraryModels={[]} onUseModel={() => {}} onOpenLibrary={() => {}} />
  </PlatformProvider></OrvletIntlProvider>));
  await flush();
  return requests;
}

test("row 2691: HDR output and two reference images reach the request and the run metadata", async (t) => {
  const requests = await mount(t);
  await input('[data-testid="images-prompt"]', "a red fox in a snowy forest");
  await click('[data-testid="images-references"]');
  assert.equal(document.querySelectorAll('[data-testid="images-reference-list"] li').length, 2);
  await click('[data-testid="images-hdr"]');
  assert.equal(document.querySelector<HTMLInputElement>('[data-testid="images-hdr"]')!.checked, true);
  await input('[data-testid="images-hdr-peak"]', "800");
  await click('[data-testid="images-generate"]');
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.deepEqual(request.references, [
    { imageId: "6f4d3c2b-1a09-4e8d-9c7b-6a5f4e3d2c1b", weight: 1 },
    { imageId: "7f4d3c2b-1a09-4e8d-9c7b-6a5f4e3d2c1c", weight: 1 },
  ]);
  assert.deepEqual(request.hdr, { peakNits: 800 });
  const note = text('[data-testid="images-note"]');
  assert.match(note ?? "", /conditioned on 2 reference images/u);
  assert.match(note ?? "", /converted to HDR \(800 nits\)/u);
});

test("row 2691: a text-only model offers no reference picker and says why", async (t) => {
  const platform = {
    listEngineImages: async () => ({ ok: true, images: [] }),
    generateEngineImage: async () => ({ ok: false as const, message: "not generated" }),
  } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={platform}>
    <ImagesTab imageModel="orvlet/flux" imageOptions={{ ...OPTIONS, family: "flux2-klein", familyName: "FLUX.2 Klein", editing: false, editingReason: "text only", control: false }}
      libraryModels={[]} onUseModel={() => {}} onOpenLibrary={() => {}} />
  </PlatformProvider></OrvletIntlProvider>));
  await flush();
  assert.equal(document.querySelector('[data-testid="images-references"]'), null);
  assert.match(text('[data-testid="images-hdr-references"]') ?? "", /takes text only/u);
});
