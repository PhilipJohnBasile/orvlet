// Model-free mounted Images panel ControlNet controls (specs/orvlet-engine-controlnet-row1282-v153.md):
// the renderer sends Main's picked image id with condition, model and strength, never a path or bytes.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { EngineImageGenerateRequest, IPlatformService, OrvletEngineModel } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ImagesTab } from "../src/settings/model-library/ImagesTab.js";

const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
async function click(selector: string) {
  const button = document.querySelector<HTMLButtonElement>(selector); assert.ok(button, selector);
  await act(async () => button.click()); await flush();
}
async function input(selector: string, value: string) {
  const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector); assert.ok(element, selector);
  const prototype = element.tagName === "TEXTAREA" ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

const IMAGE_ID = "123e4567-e89b-42d3-a456-426614174000";
const CANNY: OrvletEngineModel = {
  id: "orvlet/lllyasviel--control_v11p_sd15_canny", name: "lllyasviel--control_v11p_sd15_canny", source: "orvlet",
  format: "diffusers", path: "/m/c", sizeBytes: 1, kind: "image-control", readiness: "canny ControlNet for Stable Diffusion 1.x (safetensors).",
  capabilities: ["image-control", "image-control-canny"],
};

test("the panel sends the picked control id with condition and strength, and names the ControlNet used", async (t) => {
  const requests: EngineImageGenerateRequest[] = [];
  let picks = 0;
  const platform = {
    listEngineImages: async () => ({ ok: true, images: [] }),
    pickEngineControlImage: async () => {
      picks++;
      return picks === 1
        ? { ok: false as const, message: "No image chosen.", cancelled: true }
        : { ok: true as const, imageId: IMAGE_ID, name: "garden-edges.png", width: 640, height: 480, dataUrl: "data:image/png;base64,AA==" };
    },
    generateEngineImage: async (request: EngineImageGenerateRequest) => {
      requests.push(structuredClone(request));
      return {
        ok: true as const, model: "orvlet/sd15", seconds: 6.5,
        images: [{ id: "image-20261010-120000-0123abcd.png", createdAt: 1, bytes: 9, control: { model: CANNY.id, type: "canny" as const, scale: 0.6 } }],
      };
    },
  } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={platform}>
    <ImagesTab imageModel="orvlet/sd15" controlModels={[CANNY]} onOpenLibrary={() => {}} />
  </PlatformProvider></OrvletIntlProvider>));
  await flush();

  assert.match(document.querySelector('[data-testid="images-control"]')!.textContent!, /1 in the Library/u);
  await click('[data-testid="images-choose-control"]');
  assert.equal(document.querySelector('[data-testid="images-control-chosen"]'), null, "a cancelled pick changes nothing");
  assert.equal(document.querySelector('[data-testid="images-error"]'), null);
  await click('[data-testid="images-choose-control"]');
  assert.match(document.querySelector('[data-testid="images-control-chosen"]')!.textContent!, /garden-edges\.png \(640×480\)/u);

  await input('[data-testid="images-prompt"]', "a stone garden");
  await input('[data-testid="images-control-scale"]', "2.5");
  await click('[data-testid="images-generate"]');
  assert.equal(requests.length, 0);
  assert.match(document.querySelector('[data-testid="images-error"]')!.textContent!, /0 to 2/u);
  await input('[data-testid="images-control-scale"]', "0.6");
  await click('[data-testid="images-generate"]');
  assert.equal(requests.length, 1);
  const { requestId: _requestId, ...settings } = requests[0]!;
  assert.deepEqual(settings, { prompt: "a stone garden", control: { imageId: IMAGE_ID, type: "canny", scale: 0.6 } });
  assert.match(document.querySelector('[data-testid="images-note"]')!.textContent!,
    /conditioned by orvlet\/lllyasviel--control_v11p_sd15_canny \(canny, strength 0\.6\)/u);

  await click('[data-testid="images-control-remove"]');
  await click('[data-testid="images-generate"]');
  assert.equal(requests[1]!.control, undefined, "removing the control image returns to text-to-image");
});
