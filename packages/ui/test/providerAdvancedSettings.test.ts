import assert from "node:assert/strict";
import test from "node:test";
import {
  parseCustomHeaders,
  parseResponseTimeoutMinutes,
  withProviderApiPatch,
} from "../src/settings/model-provider-section/ProviderAdvancedSection.js";
import { encodeCustomModelValue } from "../../shared/src/custom-model-value.js";
import { roleDefaultSelectionFromPicker } from "../src/settings/model-provider-section/DefaultModelsSection.js";

test("response timeout field accepts minutes, clears when empty and rejects out-of-range values", () => {
  assert.deepEqual(parseResponseTimeoutMinutes(""), { ok: true, ms: null });
  assert.deepEqual(parseResponseTimeoutMinutes("30"), { ok: true, ms: 1_800_000 });
  assert.deepEqual(parseResponseTimeoutMinutes("0.5"), { ok: true, ms: 30_000 });
  assert.equal(parseResponseTimeoutMinutes("0").ok, false);
  assert.equal(parseResponseTimeoutMinutes("2000").ok, false);
  assert.equal(parseResponseTimeoutMinutes("soon").ok, false);
});

test("custom headers parse one Name: value per line and never echo values in errors", () => {
  assert.deepEqual(parseCustomHeaders("X-Gateway-Token: secret-value\n\nX-Org: a:b"), {
    ok: true,
    headers: { "X-Gateway-Token": "secret-value", "X-Org": "a:b" },
  });
  const duplicate = parseCustomHeaders("X-A: secret-one\nx-a: secret-two");
  assert.equal(duplicate.ok, false);
  assert.equal(JSON.stringify(duplicate).includes("secret"), false);
  assert.equal(parseCustomHeaders("Bad Name: v").ok, false);
  assert.equal(parseCustomHeaders("X-A:").ok, false);
  assert.equal(parseCustomHeaders("   ").ok, false);
});

test("an API patch touches only its own leaves of the personal overlay", () => {
  const provider = {
    providerId: "p",
    enabled: true,
    executable: true,
    hasPersonalConfig: true,
    models: [],
    config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:8080/v1" } },
    personalConfig: { api: { baseUrl: "http://127.0.0.1:8080/v1" } },
  } as never;
  const next = withProviderApiPatch(provider, { responseTimeoutMs: 60_000 });
  assert.deepEqual(next.personalConfig.api, {
    baseUrl: "http://127.0.0.1:8080/v1",
    responseTimeoutMs: 60_000,
  });
  assert.equal(next.config.api?.type, "openai-chat-completions");
});

test("the role picker completes the reasoning level and maps the chat choice to clear", () => {
  const view = {
    providers: [
      {
        providerId: "llama-cpp",
        models: [
          {
            modelId: "llama-3.2-1b",
            config: { optionSpecs: { reasoningLevel: { values: ["default"] } } },
          },
        ],
      },
    ],
  } as never;
  assert.equal(roleDefaultSelectionFromPicker("same-as-chat", view), null);
  assert.deepEqual(
    roleDefaultSelectionFromPicker(encodeCustomModelValue("llama-cpp", "llama-3.2-1b"), view),
    {
      providerId: "llama-cpp",
      modelId: "llama-3.2-1b",
      options: { reasoningLevel: "default" },
    },
  );
});
