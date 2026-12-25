// Row 1501, v295 image case (specs/orvlet-engine-images.md, "Options of the chosen model"): the
// mounted Images panel offers only what the chosen model accepts, says why the rest is missing,
// and never sends a setting the model does not take.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { EngineImageGenerateRequest, EngineImageOptions, IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ImagesTab } from "../src/settings/model-library/ImagesTab.js";
import { imageSizeChoicesFor, parseSteps } from "../src/settings/model-library/imagesPanelShared.js";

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
  const button = document.querySelector<HTMLButtonElement>(selector); assert.ok(button, selector);
  await act(async () => button.click()); await flush();
}

const KLEIN: EngineImageOptions = {
  family: "flux2-klein", familyName: "FLUX.2 Klein", nativeWidth: 1024, nativeHeight: 1024, sizeMultiple: 16,
  minSide: 256, maxSide: 2048, maxPixels: 2048 * 2048, maxImages: 4, defaultSteps: 4, maxSteps: 50,
  guidance: false, negativePrompt: false, editing: false,
  editingReason: "FLUX.2 Klein makes images from text only in the Orvlet Engine; it has no image-to-image or masked edits.",
  control: false,
};
const SD15: EngineImageOptions = {
  ...KLEIN, family: "stable-diffusion", familyName: "Stable Diffusion", nativeWidth: 512, nativeHeight: 512,
  sizeMultiple: 64, defaultSteps: 25, maxSteps: 100, guidance: true, negativePrompt: true, editing: true,
  editingReason: null, control: true,
};
const IMAGE = { id: "image-20261011-120000-0123abcd.png", createdAt: 1, bytes: 9, width: 1024, height: 1024 };

async function mount(t: test.TestContext, options: EngineImageOptions | undefined) {
  const requests: EngineImageGenerateRequest[] = [];
  const platform = {
    listEngineImages: async () => ({ ok: true, images: [IMAGE] }),
    readEngineImage: async () => ({ ok: true, dataUrl: "data:image/png;base64,AA==" }),
    pickEngineControlImage: async () => ({ ok: false, message: "No image chosen.", cancelled: true }),
    generateEngineImage: async (request: EngineImageGenerateRequest) => {
      requests.push(structuredClone(request));
      return { ok: true as const, model: "orvlet/m", seconds: 1, images: [{ ...IMAGE, width: 1024, height: 768 }] };
    },
  } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={platform}>
    <ImagesTab imageModel="orvlet/m" {...(options ? { imageOptions: options } : {})} onOpenLibrary={() => {}} />
  </PlatformProvider></OrvletIntlProvider>));
  await flush();
  return requests;
}

const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;

test("a text-only, guidance-distilled model: no Edit…, no guidance, no control images, and why", async (t) => {
  const requests = await mount(t, KLEIN);
  assert.match(text('[data-testid="images-options"]')!, /FLUX\.2 Klein on this Mac: sides 256–2048 pixels in multiples of 16, 1–4 images per request, no edits, no guidance, up to 50 steps\./u);
  assert.match(text('[data-testid="images-size"]')!, /Model's native size \(1024 × 1024\)/u);
  assert.ok(document.querySelector('[data-testid="images-count"]'), "a batch count is offered");
  const guidance = document.querySelector<HTMLInputElement>('[data-testid="images-guidance"]')!;
  assert.equal(guidance.disabled, true);
  assert.equal(guidance.placeholder, "Not used");
  assert.equal(document.querySelector('[data-testid="images-control"]'), null);
  assert.match(text('[data-testid="images-control-unavailable"]')!, /FLUX\.2 Klein takes no ControlNet conditioning/u);
  assert.equal(document.querySelector('[data-testid="images-gallery-edit"]'), null, "Edit… is not offered");
  assert.match(text('[data-testid="images-edit-unavailable"]')!, /text only/u);
  assert.equal(document.querySelector<HTMLInputElement>('[data-testid="images-steps"]')!.placeholder, "Default (4)");

  await input('[data-testid="images-prompt"]', "a lighthouse");
  await input('[data-testid="images-steps"]', "60");
  await click('[data-testid="images-generate"]');
  assert.equal(requests.length, 0, "steps above the model's maximum are refused before sending");
  assert.match(text('[data-testid="images-error"]')!, /1 to 50/u);
  await input('[data-testid="images-steps"]', "");
  await click('[data-testid="images-generate"]');
  const { requestId: _id, ...sent } = requests[0]!;
  assert.deepEqual(sent, { prompt: "a lighthouse" }, "nothing the model does not take is sent");
  assert.match(text('[data-testid="images-note"]')!, /Generated at 1024 × 768 with orvlet\/m/u);
});

test("an editable Stable Diffusion model keeps Edit…, guidance and control images", async (t) => {
  await mount(t, SD15);
  assert.ok(document.querySelector('[data-testid="images-gallery-edit"]'));
  assert.equal(document.querySelector('[data-testid="images-edit-unavailable"]'), null);
  assert.equal(document.querySelector<HTMLInputElement>('[data-testid="images-guidance"]')!.disabled, false);
  assert.ok(document.querySelector('[data-testid="images-control"]'));
  assert.match(text('[data-testid="images-size"]')!, /\(512 × 512\)/u);
});

test("an engine that reports no options keeps today's controls and the engine still checks", async (t) => {
  await mount(t, undefined);
  assert.equal(document.querySelector('[data-testid="images-options"]'), null);
  assert.equal(document.querySelector('[data-testid="images-count"]'), null, "no batch count without reported options");
  assert.ok(document.querySelector('[data-testid="images-gallery-edit"]'));
});

test("size choices leave out presets the family refuses", () => {
  const values = (options: EngineImageOptions | undefined) => imageSizeChoicesFor(options).map((choice) => choice.value);
  assert.deepEqual(values(SD15), values(undefined), "every preset is a multiple of 64");
  assert.deepEqual(values({ ...SD15, sizeMultiple: 128 }), ["auto", "512x512", "768x768", "1024x1024", "1024x768", "768x1024"]);
  assert.deepEqual(values({ ...SD15, maxSide: 1024 }), ["auto", "512x512", "768x768", "1024x1024", "1024x768", "768x1024"]);
  assert.deepEqual(parseSteps("100", 50), { ok: false, message: "Steps must be a whole number from 1 to 50." });
});
