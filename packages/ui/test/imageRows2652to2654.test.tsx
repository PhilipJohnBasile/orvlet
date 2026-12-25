// Rows 2652 (alpha PNG over a checkerboard), 2653 (JSON caption form) and 2654 (Kandinsky 6 and
// SANA-WM listing with a fit verdict): the mounted Images panel (specs/orvlet-engine-images.md).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { EngineImageGenerateRequest, EngineImageOptions, IPlatformService, OrvletEngineModel } from "@orvlet/shared";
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
  const button = document.querySelector<HTMLButtonElement>(selector); assert.ok(button, selector);
  await act(async () => button.click()); await flush();
}
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
const GIB = 1024 ** 3;

const BASE: EngineImageOptions = {
  family: "caption-model", familyName: "Caption Model", nativeWidth: 1024, nativeHeight: 1024, sizeMultiple: 16,
  minSide: 256, maxSide: 2048, maxPixels: 2048 * 2048, maxImages: 1, defaultSteps: 20, maxSteps: 50,
  guidance: true, negativePrompt: false, editing: false, editingReason: null, control: false,
};
const CAPTION_OPTIONS: EngineImageOptions = {
  ...BASE,
  structuredCaption: {
    format: "json",
    maxCharacters: 1500,
    schema: {
      type: "object", required: ["short_description"],
      properties: {
        short_description: { type: "string", title: "Short description" },
        objects: { type: "array", maxItems: 2, items: { type: "object", required: ["description"], properties: {
          description: { type: "string" }, location: { type: "string", enum: ["left", "center", "right"] } } } },
        style_medium: { type: "string", enum: ["photograph", "painting"] },
        lighting: { type: "object", properties: { conditions: { type: "string" } } },
      },
    },
  },
};

// A real 2×2 RGBA PNG: two see-through pixels, two opaque ones.
const RGBA_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGP8z8Dwn4GBgYGJAQoAABYBAQHpjzMYAAAAAElFTkSuQmCC";
const RGB_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAD0lEQVR4nGNgYGD4z4AGABQGAQGTZmOLAAAAAElFTkSuQmCC";

const IMAGE = (name: string) => ({ id: `image-20261031-12000${name}-0123abcd.png`, createdAt: 1, bytes: 9, width: 2, height: 2 });

async function mount(t: test.TestContext, props: {
  options?: EngineImageOptions;
  models?: OrvletEngineModel[];
  memory?: number;
  gallery?: { id: string; data: string }[];
  chosen?: string[];
}) {
  const requests: EngineImageGenerateRequest[] = [];
  const gallery = props.gallery ?? [];
  const platform = {
    listEngineImages: async () => ({ ok: true, images: gallery.map((item) => ({ id: item.id, createdAt: 1, bytes: 9, width: 2, height: 2 })) }),
    readEngineImage: async (id: string) => ({ ok: true, dataUrl: gallery.find((item) => item.id === id)?.data ?? RGB_PNG }),
    generateEngineImage: async (request: EngineImageGenerateRequest) => {
      requests.push(structuredClone(request));
      return { ok: true as const, model: "orvlet/m", seconds: 1, images: [{ ...IMAGE("1"), width: 1024, height: 1024 }] };
    },
  } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={platform}>
    <ImagesTab imageModel="orvlet/m" {...(props.options ? { imageOptions: props.options } : {})} libraryModels={props.models ?? []}
      memoryTotalBytes={props.memory} onUseModel={(id) => { props.chosen?.push(id); }} onOpenLibrary={() => {}} />
  </PlatformProvider></OrvletIntlProvider>));
  await flush();
  return requests;
}

test("row 2652: a PNG with an alpha channel sits on a checkerboard and says Save… keeps it; an RGB PNG does not", async (t) => {
  await mount(t, { gallery: [{ id: IMAGE("1").id, data: RGBA_PNG }, { id: IMAGE("2").id, data: RGB_PNG }] });
  const cards = [...document.querySelectorAll('[data-testid="images-gallery-card"]')];
  assert.equal(cards.length, 2);
  const byId = (id: string) => cards.find((card) => card.getAttribute("data-image-id") === id)!;
  const alpha = byId(IMAGE("1").id);
  const backdrop = alpha.querySelector('[data-testid="images-gallery-backdrop"]')!;
  assert.equal(backdrop.getAttribute("data-transparent"), "true");
  assert.match(backdrop.className, /linear-gradient\(45deg/u, "the checkerboard gradient is drawn behind it");
  assert.match(alpha.querySelector('[data-testid="images-gallery-transparency"]')!.textContent!, /^Has an alpha channel\. Save… keeps it\.$/u);
  const opaque = byId(IMAGE("2").id);
  assert.equal(opaque.querySelector('[data-testid="images-gallery-backdrop"]')!.getAttribute("data-transparent"), "false");
  assert.equal(opaque.querySelector('[data-testid="images-gallery-transparency"]'), null);
});

test("row 2653: a model with a caption schema gets a form that validates, builds JSON and sends it as the prompt", async (t) => {
  const requests = await mount(t, { options: CAPTION_OPTIONS });
  assert.ok(document.querySelector('[data-testid="images-caption-form"]'));
  assert.equal(document.querySelector('[data-testid="images-prompt"]'), null, "the free-text prompt is replaced by the form");
  assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="images-generate"]')!.disabled, true, "empty form: nothing to send");

  await input('[data-testid="images-caption-field-lighting.conditions"]', "golden hour");
  await click('[data-testid="images-generate"]');
  assert.equal(requests.length, 0, "a required field is missing");
  assert.match(text('[data-testid="images-caption-problem-short_description"]')!, /Short description is required/u);
  assert.match(text('[data-testid="images-error"]')!, /does not fit Caption Model's schema/u);

  await input('[data-testid="images-caption-field-short_description"]', "A red fox in snow");
  await click('[data-testid="images-caption-add-objects"]');
  await input('[data-testid="images-caption-field-objects[0].description"]', "a red fox");
  await click('[data-testid="images-caption-add-objects"]');
  await click('[data-testid="images-caption-add-objects"]');
  assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="images-caption-add-objects"]')!.disabled, true, "maxItems is 2");
  await click('[data-testid="images-caption-remove-objects[1]"]');
  await click('[data-testid="images-generate"]');
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0]!.prompt), {
    short_description: "A red fox in snow", objects: [{ description: "a red fox" }], lighting: { conditions: "golden hour" },
  });
  assert.equal(document.querySelector('[data-testid="images-error"]'), null);
});

test("row 2653: switching to text mode sends the typed prompt unchanged", async (t) => {
  const requests = await mount(t, { options: CAPTION_OPTIONS });
  await click('[data-testid="images-caption-mode"]');
  await input('[data-testid="images-prompt"]', "a lighthouse");
  await click('[data-testid="images-generate"]');
  assert.equal(requests[0]!.prompt, "a lighthouse");
});

test("row 2653: a model that reports no caption schema keeps the text prompt", async (t) => {
  await mount(t, { options: BASE });
  assert.ok(document.querySelector('[data-testid="images-prompt"]'));
  assert.equal(document.querySelector('[data-testid="images-caption-form"]'), null);
  assert.equal(document.querySelector('[data-testid="images-caption-mode"]'), null);
});

const model = (patch: Partial<OrvletEngineModel>): OrvletEngineModel => ({
  id: "m", name: "m", source: "orvlet", format: "diffusers", path: "/x", sizeBytes: 0, kind: "unsupported", readiness: "", ...patch,
}) as OrvletEngineModel;

test("row 2654: Kandinsky 6 and SANA-WM are listed with no checkpoint, and with a fit verdict once one is placed", async (t) => {
  await mount(t, { memory: 32 * GIB });
  assert.match(text('[data-testid="images-family-summary-kandinsky-6"]')!, /no checkpoint in the Library/u);
  assert.match(text('[data-testid="images-family-summary-sana-wm"]')!, /no checkpoint in the Library/u);
  assert.equal(document.querySelectorAll('[data-testid="model-fit-badge"]').length, 0);
  assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="images-family-test-kandinsky-6"]')!.disabled, true);
});

test("row 2654: a placed checkpoint the engine cannot run is sized and given a verdict, with the exact blocker and no test button", async (t) => {
  await mount(t, {
    memory: 32 * GIB,
    models: [
      model({ id: "k", name: "kandinsky-6", sizeBytes: 12 * GIB, readiness: "Kandinsky6Pipeline is not an image pipeline the Orvlet Engine implements (FLUX.1, FLUX.2 Klein and Stable Diffusion 1.x/2.x are)." }),
      model({ id: "s", name: "sana-wm", sizeBytes: 70 * GIB, readiness: "SanaWMPipeline is not an image pipeline the Orvlet Engine implements (FLUX.1)." }),
    ],
  });
  const kandinsky = document.querySelector('[data-testid="images-family-kandinsky-6"]')!;
  assert.equal(kandinsky.querySelector('[data-testid="model-fit-badge"]')!.getAttribute("data-fit"), "fits");
  assert.match(text('[data-testid="images-family-blocker-kandinsky-6"]')!, /no Kandinsky 6 pipeline/u);
  assert.equal(document.querySelector('[data-testid="images-family-sana-wm"] [data-testid="model-fit-badge"]')!.getAttribute("data-fit"), "too-large");
  assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="images-family-test-kandinsky-6"]')!.disabled, true);
});

test("row 2654: a checkpoint the engine reports as a runnable family model enables the test image", async (t) => {
  const chosen: string[] = [];
  await mount(t, { memory: 64 * GIB, chosen, models: [model({ id: "k", name: "k", kind: "image", sizeBytes: 8 * GIB, readiness: "ok",
    imageOptions: { ...BASE, family: "kandinsky-6", familyName: "Kandinsky 6" } })] });
  const button = document.querySelector<HTMLButtonElement>('[data-testid="images-family-test-kandinsky-6"]')!;
  assert.equal(button.disabled, false);
  await click('[data-testid="images-family-test-kandinsky-6"]');
  assert.deepEqual(chosen, ["k"]);
});
