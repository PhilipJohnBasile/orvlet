import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  ProviderEndpointPoolSection,
  type ProviderEndpointPoolCandidate,
} from "../src/settings/model-provider-section/ProviderEndpointPoolSection-v153Row1226.js";

const candidates: readonly ProviderEndpointPoolCandidate[] = [
  {
    providerId: "ollama-2",
    displayName: "Ollama at Studio",
    baseUrl: "http://192.168.1.42:11434/v1",
    apiType: "openai-chat-completions",
    modelIds: ["qwen", "llama"],
  },
  {
    providerId: "cloud",
    displayName: "Remote provider",
    baseUrl: "https://api.example.com/v1",
    apiType: "openai-chat-completions",
    modelIds: ["qwen"],
  },
  {
    providerId: "wrong-api",
    displayName: "Different API",
    baseUrl: "http://192.168.1.43/v1",
    apiType: "anthropic-messages",
    modelIds: ["qwen"],
  },
  {
    providerId: "different-model",
    displayName: "Different model",
    baseUrl: "http://192.168.1.44/v1",
    apiType: "openai-chat-completions",
    modelIds: ["other"],
  },
];

test("only a saved local provider with matching API type and model can join the endpoint pool", async () => {
  const saved: Array<readonly string[]> = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <ProviderEndpointPoolSection
        providerId="ollama-1"
        providerName="Ollama at Laptop"
        providerBaseUrl="http://127.0.0.1:11434/v1"
        providerApiType="openai-chat-completions"
        modelIds={["qwen"]}
        candidates={candidates}
        selectedProviderIds={[]}
        onSave={async (ids) => { saved.push(ids); }}
      />,
    ));

    assert.match(container.textContent ?? "", /Ollama at Studio/u);
    assert.doesNotMatch(container.textContent ?? "", /Remote provider/u);
    assert.doesNotMatch(container.textContent ?? "", /Different API/u);
    assert.doesNotMatch(container.textContent ?? "", /Different model/u);
    assert.equal(container.querySelectorAll('[role="switch"]').length, 1);

    const toggle = container.querySelector('[role="switch"]') as HTMLButtonElement;
    await act(async () => toggle.click());
    const save = [...container.querySelectorAll("button")].find((button) => button.textContent === "Save endpoint pool");
    assert.ok(save);
    await act(async () => save.click());
    assert.deepEqual(saved, [["ollama-2"]]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("an unavailable saved member can be removed without deleting its provider", async () => {
  const saved: Array<readonly string[]> = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <ProviderEndpointPoolSection
        providerId="ollama-1"
        providerName="Ollama at Laptop"
        providerBaseUrl="http://127.0.0.1:11434/v1"
        providerApiType="openai-chat-completions"
        modelIds={["qwen"]}
        candidates={[]}
        selectedProviderIds={["deleted-or-mismatched"]}
        onSave={async (ids) => { saved.push(ids); }}
      />,
    ));
    assert.match(container.textContent ?? "", /Saved members that no longer match are skipped/u);
    const toggle = container.querySelector('[role="switch"]') as HTMLButtonElement;
    await act(async () => toggle.click());
    const save = [...container.querySelectorAll("button")].find((button) => button.textContent === "Save endpoint pool");
    assert.ok(save);
    await act(async () => save.click());
    assert.deepEqual(saved, [[]]);
  } finally {
    await act(async () => root.unmount());
  }
});
