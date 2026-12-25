import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, LocalRuntimeModel, LocalRuntimeStatus } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { LocalModelRow } from "../src/settings/local-models/LocalModelRow.js";

const document = testDom.window.document;

async function click(button: HTMLButtonElement) {
  await act(async () => button.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
}

async function setValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    input.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
  });
}

test("Ollama chat row opens the Modelfile editor and refreshes after explicit creation", async (t) => {
  const calls: unknown[] = [];
  let changes = 0;
  const model: LocalRuntimeModel = { modelId: "qwen3:8b", kind: "chat", loaded: false };
  const runtime: LocalRuntimeStatus = {
    templateId: "ollama",
    name: "Ollama",
    baseUrl: "http://127.0.0.1:11434",
    apiType: "ollama-chat-completions",
    runtime: "ollama",
    modelIds: [model.modelId],
    models: [model],
    notes: [],
    manageable: true,
    management: {
      pull: true,
      cancelPull: true,
      load: true,
      loadKeepAlive: true,
      unload: true,
      delete: true,
      contextCopy: true,
    },
  };
  const services = {
    providerSettingsService: {
      async createLocalModelFromModelfile(input: unknown) {
        calls.push(input);
        return { model: "qwen3:8b-helper" };
      },
    },
  } as unknown as IServiceAccessor;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(
    <ServiceProvider services={services}>
      <LocalModelRow runtime={runtime} model={model} onChanged={() => { changes += 1; }} />
    </ServiceProvider>,
  ));

  const trigger = document.querySelector<HTMLButtonElement>('[data-testid="ollama-modelfile-create-open"]');
  assert.ok(trigger);
  await click(trigger);
  assert.equal(calls.length, 0);
  await setValue(document.querySelector<HTMLTextAreaElement>('[aria-label="System prompt"]')!, "Answer concisely.");
  await click(document.querySelector<HTMLButtonElement>('[data-testid="ollama-modelfile-create-submit"]')!);

  assert.deepEqual(calls, [{
    baseUrl: runtime.baseUrl,
    model: model.modelId,
    runtime: "ollama",
    outputModel: "qwen3:8b-custom",
    definition: { model: model.modelId, systemPrompt: "Answer concisely." },
  }]);
  assert.equal(changes, 1);
  assert.match(document.querySelector('[role="status"]')?.textContent ?? "", /Created qwen3:8b-helper/u);
});
