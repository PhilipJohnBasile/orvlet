// rec (Recursive Flint) is a local server that always requires its bearer token (ledger row 2042,
// specs/flint-model-library.md). The bundled catalog must not carry a key.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseOrvletBuiltinProviderConfigRules } from "../packages/provider/src/config/schema.js";

const catalog = JSON.parse(await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"));

test("the bundled catalog has a local rec template whose key is required and never bundled", () => {
  const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(catalog.config.providerConfigRules);
  const rec = providerTemplates.get("rec");
  assert.ok(rec, "rec template is missing");
  const config = rec.config.toJSON();
  assert.equal(config.api?.type, "openai-chat-completions");
  assert.equal(config.api?.baseUrl, "http://127.0.0.1:11500/v1");
  assert.equal(config.access?.type, "api-key");
  assert.equal(config.access?.apiKeyRequired, true);
  assert.match(String(config.access?.apiKeyHint), /rec auth token/);
  assert.equal(config.access?.apiKey, undefined);
});

test("the catalog revision was bumped with the rec template", () => {
  assert.ok(Number.isInteger(catalog.revision) && catalog.revision >= 46);
});
