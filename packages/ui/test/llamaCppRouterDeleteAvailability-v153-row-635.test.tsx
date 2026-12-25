import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocalModelRow } from "../src/settings/local-models/LocalModelRow.js";
import { ServiceProvider } from "../src/hooks/useServices.js";

test("router Delete is shown only for cache entries llama.cpp says it can remove", () => {
  const services = {
    providerSettingsService: {
      loadLocalModel: async () => undefined,
      unloadLocalModel: async () => undefined,
      deleteLocalModel: async () => undefined,
      createLocalModelContextCopy: async () => ({ model: "copy" }),
    },
  };
  const router = {
    templateId: "llama-cpp",
    name: "llama.cpp",
    baseUrl: "http://127.0.0.1:8080/v1",
    apiType: "openai-chat-completions",
    runtime: "llama.cpp",
    modelIds: [],
    models: [],
    notes: [],
    manageable: true,
    management: {
      pull: true,
      cancelPull: true,
      load: true,
      loadKeepAlive: false,
      unload: true,
      delete: true,
      contextCopy: false,
    },
  };
  const ollama = {
    ...router,
    templateId: "ollama",
    name: "Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    runtime: "ollama",
  };
  const rows = [
    { runtime: router, model: { modelId: "owner/cache-model", kind: "chat", deletable: true } },
    { runtime: router, model: { modelId: "owner/preset-model", kind: "chat", deletable: false } },
    { runtime: ollama, model: { modelId: "ollama-model", kind: "chat" } },
  ];
  const markup = renderToStaticMarkup(
    createElement(
      ServiceProvider,
      { services: services as never },
      ...rows.map(({ runtime, model }) =>
        createElement(LocalModelRow, {
          key: model.modelId,
          runtime: runtime as never,
          model: model as never,
          onChanged: () => undefined,
        }),
      ),
    ),
  );

  assert.equal(markup.includes('aria-label="Delete owner/cache-model"'), true, "the deletable router cache model keeps Delete");
  assert.equal(markup.includes('aria-label="Delete owner/preset-model"'), false, "a router preset has no Delete action");
  assert.equal(markup.includes('aria-label="Delete ollama-model"'), true, "Ollama's runtime-wide delete support is unchanged");
});
