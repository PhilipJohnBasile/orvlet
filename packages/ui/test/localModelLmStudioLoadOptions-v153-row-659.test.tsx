import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, LocalRuntimeStatus, LocalRuntimeModel } from "@orvlet/services";
import type { LmStudioCliLoadRequest } from "@orvlet/shared/lmStudioSpeculativeLoad";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { LocalModelRow } from "../src/settings/local-models/LocalModelRow.js";

const document = testDom.window.document;
const management = {
  pull: false,
  cancelPull: false,
  load: true,
  loadKeepAlive: false,
  unload: true,
  delete: false,
  contextCopy: false,
};

const model: LocalRuntimeModel = {
  modelId: "qwen/qwen3-8b",
  kind: "chat",
  contextWindow: 8192,
  maxContextWindow: 32768,
  loaded: false,
};

function runtime(baseUrl: string): LocalRuntimeStatus {
  return {
    templateId: "lm-studio",
    name: "LM Studio",
    baseUrl,
    apiType: "openai-chat-completions",
    runtime: "lm-studio",
    modelIds: [model.modelId],
    models: [model],
    notes: [],
    manageable: true,
    management,
  };
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
}

async function setValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

test("LM Studio local load dialog sends the selected context, GPU, parallel and TTL values", async (t) => {
  const calls: LmStudioCliLoadRequest[] = [];
  const services = {
    providerSettingsService: {
      async loadLocalModel() {
        assert.fail("CLI options must be executed by Main, not the Local Host service.");
      },
    },
  } as unknown as IServiceAccessor;
  const platform = {
    async loadLmStudioCliModel(request: LmStudioCliLoadRequest) {
      calls.push(request);
    },
  };
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => act(async () => root.unmount()));
  await act(async () =>
    root.render(
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <LocalModelRow runtime={runtime("http://127.0.0.1:1234/v1")} model={model} onChanged={() => {}} />
        </ServiceProvider>
      </PlatformProvider>,
    ),
  );

  await click(document.querySelector<HTMLButtonElement>('[data-testid="local-model-configure-load"]')!);
  const dialog = document.querySelector('[data-testid="lm-studio-load-options-dialog"]');
  assert.ok(dialog);
  const context = dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-context"]')!;
  const gpu = dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-gpu"]')!;
  const parallel = dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-parallel"]')!;
  const ttl = dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-ttl"]')!;
  assert.equal(context.disabled, false);
  assert.equal(gpu.disabled, false);
  assert.equal(parallel.disabled, false);
  assert.equal(ttl.disabled, false);

  await setValue(context, "16384");
  await setValue(gpu, "max");
  await setValue(parallel, "2");
  await setValue(ttl, "600");
  await click(dialog.querySelector<HTMLButtonElement>('[data-testid="lm-studio-load-submit"]')!);
  assert.deepEqual(calls[0], {
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen/qwen3-8b",
    loadOptions: {
      contextLength: 16384,
      gpu: "max",
      parallel: 2,
      ttlSeconds: 600,
    },
  });
});

test("the same Configure load dialog sends speculative flags through Main with standard options", async (t) => {
  const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(testDom.window.HTMLElement.prototype, "scrollIntoView");
  Object.defineProperty(testDom.window.HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => {} });
  t.after(() => {
    if (scrollIntoViewDescriptor) Object.defineProperty(testDom.window.HTMLElement.prototype, "scrollIntoView", scrollIntoViewDescriptor);
    else delete (testDom.window.HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView;
  });
  const calls: LmStudioCliLoadRequest[] = [];
  const services = {
    providerSettingsService: {
      async loadLocalModel() {
        assert.fail("A speculative or CLI-configured load must be executed by Main.");
      },
    },
  } as unknown as IServiceAccessor;
  const platform = {
    async loadLmStudioCliModel(request: LmStudioCliLoadRequest) {
      calls.push(request);
    },
  };
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => act(async () => root.unmount()));
  await act(async () =>
    root.render(
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <LocalModelRow runtime={runtime("http://127.0.0.1:1234/v1")} model={model} onChanged={() => {}} />
        </ServiceProvider>
      </PlatformProvider>,
    ),
  );

  await click(document.querySelector<HTMLButtonElement>('[data-testid="local-model-configure-load"]')!);
  const dialog = document.querySelector('[data-testid="lm-studio-load-options-dialog"]')!;
  await setValue(dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-context"]')!, "16384");
  await click(dialog.querySelector<HTMLElement>('#lmstudio-speculative-mode')!);
  const mtpOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (option) => option.textContent?.trim() === "Draft MTP",
  );
  assert.ok(mtpOption, "Draft MTP option should be available from the unified load dialog");
  await click(mtpOption);
  await setValue(dialog.querySelector<HTMLInputElement>('#lmstudio-speculative-max-draft-tokens')!, "4");
  await click(dialog.querySelector<HTMLButtonElement>('[data-testid="lm-studio-load-submit"]')!);

  assert.deepEqual(calls[0], {
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen/qwen3-8b",
    loadOptions: { contextLength: 16384 },
    speculative: { mode: "mtp", maxTokens: 4 },
  });
});

test("a network LM Studio endpoint exposes REST context only and disables local CLI flags", async (t) => {
  const services = { providerSettingsService: { async loadLocalModel() {} } } as unknown as IServiceAccessor;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => act(async () => root.unmount()));
  await act(async () =>
    root.render(
      <PlatformProvider platform={{ loadLmStudioCliModel: async () => {} }}>
        <ServiceProvider services={services}>
          <LocalModelRow runtime={runtime("http://192.168.1.20:1234/v1")} model={model} onChanged={() => {}} />
        </ServiceProvider>
      </PlatformProvider>,
    ),
  );
  await click(document.querySelector<HTMLButtonElement>('[data-testid="local-model-configure-load"]')!);
  const dialog = document.querySelector('[data-testid="lm-studio-load-options-dialog"]');
  assert.ok(dialog);
  assert.equal(dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-context"]')?.disabled, false);
  assert.equal(dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-gpu"]')?.matches(":disabled"), true);
  assert.equal(dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-parallel"]')?.matches(":disabled"), true);
  assert.equal(dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-ttl"]')?.matches(":disabled"), true);
  assert.match(dialog.textContent ?? "", /This endpoint accepts context length through REST/u);
});

test("a local endpoint disables CLI flags when the Main platform operation is unavailable", async (t) => {
  const services = { providerSettingsService: { async loadLocalModel() {} } } as unknown as IServiceAccessor;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => act(async () => root.unmount()));
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <LocalModelRow runtime={runtime("http://127.0.0.1:1234/v1")} model={model} onChanged={() => {}} />
      </ServiceProvider>,
    ),
  );
  await click(document.querySelector<HTMLButtonElement>('[data-testid="local-model-configure-load"]')!);
  const dialog = document.querySelector('[data-testid="lm-studio-load-options-dialog"]');
  assert.ok(dialog);
  assert.equal(dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-context"]')?.disabled, false);
  assert.equal(dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-gpu"]')?.disabled, true);
  assert.equal(dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-parallel"]')?.disabled, true);
  assert.equal(dialog.querySelector<HTMLInputElement>('[data-testid="lm-studio-load-ttl"]')?.disabled, true);
  assert.match(dialog.textContent ?? "", /desktop's Main process/u);
});
