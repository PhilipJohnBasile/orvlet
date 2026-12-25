// Model-free mounted production controls; this does not qualify the native picker or generation.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { EngineImageGenerateRequest, EngineImageGenerateResult, EngineImageProgress, IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ImagesTab } from "../src/settings/model-library/ImagesTab.js";
const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
async function click(selector: string) {
  const button = document.querySelector<HTMLButtonElement>(selector); assert.ok(button);
  await act(async () => button.click()); await flush();
}
async function input(selector: string, value: string) {
  const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector); assert.ok(element);
  const prototype = element.tagName === "TEXTAREA" ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}
async function mount(t: test.TestContext, ports: Partial<IPlatformService>) {
  const platform = { listEngineImages: async () => ({ ok: true, images: [] }), ...ports } as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={platform}>
    <ImagesTab imageModel="local/flux-dev" onOpenLibrary={() => {}} />
  </PlatformProvider></OrvletIntlProvider>));
  await flush();
}

test("mounted controls preserve Cancel/error drafts, exact ordered scales and CFG, and isolate progress", async (t) => {
  let picker: string[] | Error = ["/fixture/style.safetensors", "/fixture/light.safetensors"];
  let pickCount = 0;
  const requests: EngineImageGenerateRequest[] = [];
  let finish!: (result: EngineImageGenerateResult) => void;
  const pending = new Promise<EngineImageGenerateResult>((resolve) => { finish = resolve; });
  let progress!: (value: EngineImageProgress) => void;
  const cancelled: string[] = [];
  await mount(t, {
    selectFiles: async () => { pickCount++; if (picker instanceof Error) throw picker; return picker; },
    generateEngineImage: async (request) => { requests.push(structuredClone(request)); return pending; },
    onEngineImageProgress: (callback) => { progress = callback; return () => {}; },
    cancelEngineImage: async (id) => { cancelled.push(id); return { ok: true }; },
  });
  assert.equal(pickCount, 0);
  await click('[data-testid="images-choose-loras"]');
  await input('[aria-label="LoRA 1 scale"]', "0.75");
  await input('[aria-label="LoRA 2 scale"]', "-0.25");
  picker = []; await click('[data-testid="images-choose-loras"]');
  assert.equal(document.querySelector<HTMLInputElement>('[aria-label="LoRA 2 scale"]')?.value, "-0.25");
  picker = ["relative.safetensors"]; await click('[data-testid="images-choose-loras"]');
  assert.equal(document.querySelectorAll('[data-testid="images-lora"]').length, 2);
  picker = new Error("synthetic chooser failure"); await click('[data-testid="images-choose-loras"]');
  assert.match(document.querySelector('[data-testid="images-error"]')!.textContent!, /synthetic chooser failure/u);
  await input('[data-testid="images-prompt"]', "glass flower");
  await input('[data-testid="images-steps"]', "28");
  await input('[data-testid="images-seed"]', "7");
  await input('[data-testid="images-guidance"]', "31");
  await click('[data-testid="images-generate"]'); assert.equal(requests.length, 0);
  await input('[data-testid="images-guidance"]', "3.5");
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-testid="images-generate"]')!.click();
    document.querySelector('[data-testid="images-prompt"]')!.dispatchEvent(
      new testDom.window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  });
  await flush(); assert.equal(requests.length, 1, "same-turn button and shortcut admit once");
  const { requestId, ...settings } = requests[0]!;
  assert.deepEqual(settings, { prompt: "glass flower", seed: 7, steps: 28, guidanceScale: 3.5,
    loras: [{ path: "/fixture/style.safetensors", scale: 0.75 }, { path: "/fixture/light.safetensors", scale: -0.25 }] });
  assert.equal(document.querySelector<HTMLInputElement>('[aria-label="LoRA 1 scale"]')!.disabled, true);
  await act(async () => progress({ requestId: crypto.randomUUID(), phase: "denoising", step: 99, steps: 100, image: 1, images: 1 }));
  assert.equal(document.querySelector('[data-testid="images-progress"]')!.textContent!.includes("99"), false);
  await act(async () => progress({ requestId, phase: "denoising", step: 2, steps: 28, image: 1, images: 1 }));
  assert.match(document.querySelector('[data-testid="images-progress"]')!.textContent!, /Step 2 of 28/u);
  await click('[data-testid="images-cancel"]'); assert.deepEqual(cancelled, [requestId]);
  await act(async () => finish({ ok: false, message: "cancelled", cancelled: true }));
  assert.equal(document.querySelectorAll('[data-testid="images-lora"]').length, 2);
  assert.equal(document.querySelector<HTMLInputElement>('[aria-label="LoRA 2 scale"]')?.value, "-0.25");
});

test("remove and blank guidance preserve the no-adapter request; blank scale refuses", async (t) => {
  const requests: EngineImageGenerateRequest[] = [];
  await mount(t, {
    selectFiles: async () => ["/fixture/style.safetensors"],
    generateEngineImage: async (request) => { requests.push(request); return { ok: false, message: "synthetic unavailable model" }; },
  });
  await click('[data-testid="images-choose-loras"]');
  await input('[aria-label="LoRA 1 scale"]', "");
  await input('[data-testid="images-prompt"]', "flower");
  await click('[data-testid="images-generate"]'); assert.equal(requests.length, 0);
  await click('[aria-label="Remove LoRA 1"]');
  await click('[data-testid="images-generate"]'); assert.equal(requests.length, 1);
  assert.deepEqual(Object.keys(requests[0]!).sort(), ["prompt", "requestId"]);
});
