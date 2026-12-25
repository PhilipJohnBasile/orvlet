// Local runtimes that serve Chat, Anthropic Messages and OpenAI Responses on one origin get one
// template per wire (specs/provider-neutral-models.md, "Local providers").
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseOrvletBuiltinProviderConfigRules } from "../packages/provider/src/config/schema.js";

const catalog = JSON.parse(
  await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
);
const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(catalog.config.providerConfigRules);

type ExpectedTemplate = readonly [name: string, type: string, baseUrl: string, promptCacheKey?: string];

const EXPECTED: Readonly<Record<string, ExpectedTemplate>> = {
  "ollama-messages": ["Ollama (Anthropic)", "anthropic-messages", "http://127.0.0.1:11434/v1"],
  "ollama-responses": ["Ollama (Responses)", "openai-responses", "http://127.0.0.1:11434/v1"],
  "omlx-messages": ["oMLX (Anthropic)", "anthropic-messages", "http://127.0.0.1:8000/v1"],
  "omlx-responses": ["oMLX (Responses)", "openai-responses", "http://127.0.0.1:8000/v1", "prompt_cache_key"],
  "mtplx-messages": ["MTPLX (Anthropic)", "anthropic-messages", "http://127.0.0.1:8000/v1", "mtplx-session-header"],
  "mtplx-responses": ["MTPLX (Responses)", "openai-responses", "http://127.0.0.1:8000/v1", "mtplx-session-header"],
  "osaurus-messages": ["Osaurus (Anthropic)", "anthropic-messages", "http://127.0.0.1:1337"],
  "osaurus-responses": ["Osaurus (Responses)", "openai-responses", "http://127.0.0.1:1337/v1"],
  "atomic-chat": ["Atomic Chat", "openai-chat-completions", "http://127.0.0.1:1337/v1"],
  "mlx-serve-messages": ["mlx-serve (Anthropic)", "anthropic-messages", "http://127.0.0.1:11234/v1"],
  "mlx-serve-responses": ["mlx-serve (Responses)", "openai-responses", "http://127.0.0.1:11234/v1", "prompt_cache_key"],
  "magnitude-messages": ["Magnitude (Anthropic)", "anthropic-messages", "http://127.0.0.1:10100/inference/anthropic/v1"],
  "llama-app-messages": ["Llama (Anthropic)", "anthropic-messages", "http://127.0.0.1:9931/v1"],
  "llama-app-responses": ["Llama (Responses)", "openai-responses", "http://127.0.0.1:9931/v1", "llama-cpp-slot"],
  "tensorfold-messages": ["TensorFold (Anthropic)", "anthropic-messages", "http://127.0.0.1:8080/v1"],
  "tensorfold-responses": ["TensorFold (Responses)", "openai-responses", "http://127.0.0.1:8080/v1"],
  "rapid-mlx-messages": ["Rapid-MLX (Anthropic)", "anthropic-messages", "http://127.0.0.1:8000/v1"],
  "rapid-mlx-responses": ["Rapid-MLX (Responses)", "openai-responses", "http://127.0.0.1:8000/v1"],
  "vmlx-messages": ["vMLX (Anthropic)", "anthropic-messages", "http://127.0.0.1:8000/v1"],
  "vmlx-responses": ["vMLX (Responses)", "openai-responses", "http://127.0.0.1:8000/v1"],
  "vmlx-gateway": ["vMLX (desktop gateway)", "openai-chat-completions", "http://127.0.0.1:8080/v1"],
  "vmlx-gateway-messages": ["vMLX desktop gateway (Anthropic)", "anthropic-messages", "http://127.0.0.1:8080/v1"],
  "vmlx-gateway-responses": ["vMLX desktop gateway (Responses)", "openai-responses", "http://127.0.0.1:8080/v1"],
  "inco-splash-messages": ["Inco Splash (Anthropic)", "anthropic-messages", "http://127.0.0.1:8000/v1"],
  "inco-splash-responses": ["Inco Splash (Responses)", "openai-responses", "http://127.0.0.1:8000/v1", "prompt_cache_key"],
};

test("triple-wire local runtimes have one keyless template per served wire", () => {
  assert.equal(Object.keys(EXPECTED).length, 25);
  for (const [templateId, [name, type, baseUrl, promptCacheKey]] of Object.entries(EXPECTED)) {
    const template = providerTemplates.get(templateId);
    assert.ok(template, `${templateId} template is missing`);
    assert.equal(template.templateNameMap["en-US"], name, templateId);
    const config = template.config.toJSON();
    assert.equal(config.api?.type, type, templateId);
    assert.equal(config.api?.baseUrl, baseUrl, templateId);
    assert.equal(config.api?.promptCacheKey, promptCacheKey, templateId);
    assert.equal(config.access?.apiKeyRequired, undefined, templateId);
    assert.deepEqual(config.builtinModelIds, [], templateId);
  }
});

test("Magnitude has no Responses template, because no such route is documented or measured", () => {
  assert.equal(providerTemplates.get("magnitude-responses"), undefined);
});

test("oMLX templates steer the user to an inference sub-key without requiring one", () => {
  const hint =
    "If oMLX asks for a key, use an inference sub-key from oMLX's API key settings, not the main key (that one also opens admin).";
  for (const templateId of ["omlx", "omlx-messages", "omlx-responses"]) {
    const template = providerTemplates.get(templateId);
    assert.ok(template, `${templateId} template is missing`);
    const config = template.config.toJSON();
    assert.equal(config.access?.apiKeyHint, hint, templateId);
    assert.equal(config.access?.apiKeyRequired, undefined, templateId);
  }
});

test("Unsloth has one template per served wire, each marking its key required with a hint", () => {
  const hint =
    "Unsloth needs an API key unless keyless API access is on. Copy a key from Unsloth's settings, or turn on keyless API access there.";
  const expected: Readonly<Record<string, ExpectedTemplate>> = {
    unsloth: ["Unsloth", "openai-chat-completions", "http://127.0.0.1:8888/v1"],
    "unsloth-messages": ["Unsloth (Anthropic)", "anthropic-messages", "http://127.0.0.1:8888/v1"],
    "unsloth-responses": ["Unsloth (Responses)", "openai-responses", "http://127.0.0.1:8888/v1"],
  };
  for (const [templateId, [name, type, baseUrl]] of Object.entries(expected)) {
    const template = providerTemplates.get(templateId);
    assert.ok(template, `${templateId} template is missing`);
    assert.equal(template.templateNameMap["en-US"], name, templateId);
    const config = template.config.toJSON();
    assert.equal(config.api?.type, type, templateId);
    assert.equal(config.api?.baseUrl, baseUrl, templateId);
    assert.equal(config.access?.apiKeyRequired, true, templateId);
    assert.equal(config.access?.apiKeyHint, hint, templateId);
    assert.deepEqual(config.builtinModelIds, [], templateId);
  }
});

test("the catalog revision was bumped with the local wire templates", () => {
  assert.ok(Number.isInteger(catalog.revision) && catalog.revision >= 50);
});
