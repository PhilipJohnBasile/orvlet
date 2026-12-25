// Inco Splash and Strata are user-run local engines with loopback templates
// (specs/provider-neutral-models.md, "Engine landscape parity (October 2026)").
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseOrvletBuiltinProviderConfigRules } from "../packages/provider/src/config/schema.js";

const catalog = JSON.parse(
  await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
);
const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(catalog.config.providerConfigRules);

test("the bundled catalog has a local Inco Splash template on its documented default port", () => {
  const splash = providerTemplates.get("inco-splash");
  assert.ok(splash, "inco-splash template is missing");
  const config = splash.config.toJSON();
  assert.equal(config.api?.type, "openai-chat-completions");
  assert.equal(config.api?.baseUrl, "http://127.0.0.1:8000/v1");
  assert.equal(config.api?.promptCacheKey, "prompt_cache_key");
  assert.deepEqual(config.builtinModelIds, []);
});

test("the bundled catalog has a local Strata template on its documented default port", () => {
  const strata = providerTemplates.get("strata");
  assert.ok(strata, "strata template is missing");
  const config = strata.config.toJSON();
  assert.equal(config.api?.type, "openai-chat-completions");
  assert.equal(config.api?.baseUrl, "http://127.0.0.1:8080/v1");
  assert.deepEqual(config.builtinModelIds, []);
});

test("the catalog revision was bumped with the Splash and Strata templates", () => {
  assert.ok(Number.isInteger(catalog.revision) && catalog.revision >= 44);
});
