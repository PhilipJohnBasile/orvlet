import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OllamaModelfileEditorV153Row1100 } from "../src/settings/local-models/OllamaModelfileEditorV153Row1100.js";

const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

async function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
    setter?.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
  });
}

test("Ollama model editor previews prompt and stop directives and packages only after an explicit click", async (t) => {
  const calls: unknown[] = [];
  const busy: boolean[] = [];
  const created: string[] = [];
  const services = {
    providerSettingsService: {
      createLocalModelFromModelfile: async (input: unknown) => {
        calls.push(input);
        return { model: "library/mlx/Qwen3-0.6B:helper" };
      },
    },
  } as unknown as IServiceAccessor;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });

  await act(async () => root.render(
    <ServiceProvider services={services}>
      <OllamaModelfileEditorV153Row1100
        baseUrl="http://127.0.0.1:11434"
        model={{ modelId: "library/mlx/Qwen3-0.6B", kind: "chat" }}
        disabled={false}
        onBusyChange={(value) => busy.push(value)}
        onCreated={(model) => created.push(model)}
      />
    </ServiceProvider>,
  ));

  const trigger = document.querySelector<HTMLButtonElement>('[data-testid="ollama-modelfile-create-open"]');
  assert.ok(trigger);
  await act(async () => trigger.click());
  await flush();
  assert.equal(calls.length, 0, "opening the editor is local and does not contact Ollama");

  const output = document.querySelector<HTMLInputElement>('[aria-label="New model name"]');
  const system = document.querySelector<HTMLTextAreaElement>('[aria-label="System prompt"]');
  const stops = document.querySelector<HTMLTextAreaElement>('[aria-label="Stop sequences"]');
  const temperature = document.querySelector<HTMLInputElement>('[aria-label="Temperature"]');
  assert.ok(output && system && stops && temperature);
  await setValue(output, "library/mlx/Qwen3-0.6B:helper");
  await setValue(system, "Answer with concise steps.\nKeep the user's file private.");
  await setValue(stops, '["USER:", "<|end|>"]');
  await setValue(temperature, "0.4");
  await flush();

  const preview = document.querySelector<HTMLTextAreaElement>('[aria-label="Generated Modelfile preview"]');
  assert.ok(preview);
  assert.match(preview.value, /^FROM library\/mlx\/Qwen3-0\.6B\n/u);
  assert.match(preview.value, /PARAMETER temperature 0\.4/u);
  assert.match(preview.value, /PARAMETER stop "USER:"/u);
  assert.match(preview.value, /PARAMETER stop "<\|end\|>"/u);
  assert.match(preview.value, /SYSTEM """Answer with concise steps\./u);
  assert.equal(calls.length, 0, "editing and previewing stay local");

  const submit = document.querySelector<HTMLButtonElement>('[data-testid="ollama-modelfile-create-submit"]');
  assert.ok(submit);
  await act(async () => submit.click());
  await flush();
  assert.deepEqual(calls, [{
    baseUrl: "http://127.0.0.1:11434",
    model: "library/mlx/Qwen3-0.6B",
    runtime: "ollama",
    outputModel: "library/mlx/Qwen3-0.6B:helper",
    definition: {
      model: "library/mlx/Qwen3-0.6B",
      temperature: 0.4,
      stopSequences: ["USER:", "<|end|>"],
      systemPrompt: "Answer with concise steps.\nKeep the user's file private.",
    },
  }]);
  assert.deepEqual(created, ["library/mlx/Qwen3-0.6B:helper"]);
  assert.deepEqual(busy, [true, false]);
  assert.equal(document.querySelector('[data-testid="ollama-modelfile-editor"]'), null);
});

test("canceling the editor discards the draft and never packages it", async (t) => {
  let calls = 0;
  const services = { providerSettingsService: { createLocalModelFromModelfile: async () => { calls += 1; return { model: "unused" }; } } } as unknown as IServiceAccessor;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(
    <ServiceProvider services={services}>
      <OllamaModelfileEditorV153Row1100
        baseUrl="http://127.0.0.1:11434"
        model={{ modelId: "qwen3:8b", kind: "chat" }}
        disabled={false}
        onBusyChange={() => {}}
        onCreated={() => {}}
      />
    </ServiceProvider>,
  ));
  await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ollama-modelfile-create-open"]')!.click());
  await flush();
  const system = document.querySelector<HTMLTextAreaElement>('[aria-label="System prompt"]')!;
  await setValue(system, "unsaved draft");
  await act(async () => {
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Cancel")!.click();
  });
  await flush();
  assert.equal(calls, 0);
  assert.equal(document.querySelector('[data-testid="ollama-modelfile-editor"]'), null);
});

test("a rapid duplicate submit reaches Ollama once", async (t) => {
  let calls = 0;
  let resolveCreate: ((value: { model: string }) => void) | undefined;
  const services = {
    providerSettingsService: {
      createLocalModelFromModelfile: async () => {
        calls += 1;
        return new Promise<{ model: string }>((resolve) => { resolveCreate = resolve; });
      },
    },
  } as unknown as IServiceAccessor;
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(
    <ServiceProvider services={services}>
      <OllamaModelfileEditorV153Row1100
        baseUrl="http://127.0.0.1:11434"
        model={{ modelId: "qwen3:8b", kind: "chat" }}
        disabled={false}
        onBusyChange={() => {}}
        onCreated={() => {}}
      />
    </ServiceProvider>,
  ));
  await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ollama-modelfile-create-open"]')!.click());
  await flush();
  const form = document.querySelector("form");
  assert.ok(form);
  await act(async () => {
    const submitEvent = () => form.dispatchEvent(new testDom.window.Event("submit", { bubbles: true, cancelable: true }));
    submitEvent();
    submitEvent();
  });
  assert.equal(calls, 1);
  assert.equal(document.querySelector<HTMLInputElement>('[aria-label="New model name"]')?.disabled, true);
  await act(async () => { resolveCreate?.({ model: "qwen3:8b-helper" }); await new Promise((resolve) => setTimeout(resolve, 10)); });
  assert.equal(document.querySelector('[data-testid="ollama-modelfile-editor"]'), null);
});
