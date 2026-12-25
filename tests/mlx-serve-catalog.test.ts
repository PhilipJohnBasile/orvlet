// mlx-serve is a local runtime on port 11234 with an Ollama-compatible API
// (specs/provider-neutral-models.md, "Local providers").
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseOrvletBuiltinProviderConfigRules } from "../packages/provider/src/config/schema.js";
import { LOCAL_RUNTIME_CANDIDATES } from "../packages/services/src/model-provider/providerLocalRuntimeDetection.js";

const catalog = JSON.parse(
  await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
);

test("the bundled catalog has a keyless local mlx-serve template on its default port", () => {
  const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(catalog.config.providerConfigRules);
  const template = providerTemplates.get("mlx-serve");
  assert.ok(template, "mlx-serve template is missing");
  const config = template.config.toJSON();
  assert.equal(config.api?.type, "openai-chat-completions");
  assert.equal(config.api?.baseUrl, "http://127.0.0.1:11234/v1");
  assert.equal(config.access?.apiKeyRequired, undefined);
  assert.deepEqual(config.builtinModelIds, []);
});

test("Detect local runtimes probes mlx-serve's port and names the shared ports by what may answer", () => {
  assert.ok(LOCAL_RUNTIME_CANDIDATES.some((candidate) => candidate.baseUrl === "http://127.0.0.1:11234/v1" && candidate.templateId === "mlx-serve"));
  assert.equal(LOCAL_RUNTIME_CANDIDATES.find((candidate) => candidate.baseUrl.includes(":1337/"))?.name, "Osaurus or Atomic Chat");
});

test("the catalog revision was bumped with the mlx-serve template", () => {
  assert.ok(Number.isInteger(catalog.revision) && catalog.revision >= 40);
});
