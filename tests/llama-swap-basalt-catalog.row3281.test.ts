// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --test tests/llama-swap-basalt-catalog.row3281.test.ts
// Ledger row 3281 (specs/llama-swap-basalt-and-disconnect-abort.md): llama-swap comparator catalog
// metadata and explicit non-port-guessed Basalt provider template.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseOrvletBuiltinProviderConfigRules } from "../packages/provider/src/config/schema.js";
import {
  MANAGED_ENGINE_COMPARATORS,
  managedEngineRequestSchema,
} from "../packages/shared/src/managed-engine-installs.js";
import { formatProviderDisplayName } from "../packages/shared/src/model-display-name.js";
import { LOCAL_RUNTIME_CANDIDATES } from "../packages/services/src/model-provider/providerLocalRuntimeDetection.js";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.js";

const catalog = JSON.parse(
  await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
);
const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(catalog.config.providerConfigRules);

test("llama-swap is cataloged as an MIT recipe-pending comparator with zero automatic mutation or network calls", async (t) => {
  const entry = MANAGED_ENGINE_COMPARATORS.find((item) => item.id === "llama-swap");
  assert.ok(entry, "llama-swap entry missing from MANAGED_ENGINE_COMPARATORS");
  assert.equal(entry.name, "llama-swap");
  assert.equal(entry.license, "MIT");
  assert.equal(entry.sourceUrl, "https://github.com/mostlygeek/llama-swap");
  assert.equal(entry.managedState, "recipe-pending");
  assert.match(entry.upstreamCapabilities, /model swapping/iu);
  assert.match(entry.upstreamCapabilities, /disconnect/iu);
  assert.equal(managedEngineRequestSchema.safeParse({ engine: "llama-swap" }).success, false);

  const root = await mkdtemp(join(tmpdir(), "row3281-llama-swap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let fetches = 0;
  const manager = createManagedEngineManager({
    root,
    logger: { info() {}, warn() {} },
    fetchImpl: async () => {
      fetches += 1;
      throw new Error("Unexpected network access");
    },
  });
  t.after(() => manager.dispose());
  await manager.start();
  const status = await manager.status();
  assert.ok(status.reviewedComparators?.some((item) => item.id === "llama-swap"));
  await assert.rejects(manager.startEngine({ engine: "llama-swap" }), /Unknown managed engine/u);
  assert.equal(fetches, 0);
});

test("Basalt is a bundled provider template with NO guessed baseUrl or port and never appears in port probing", () => {
  assert.ok(Number.isInteger(catalog.revision) && catalog.revision >= 55);
  const basalt = providerTemplates.get("basalt");
  assert.ok(basalt, "basalt template missing from orvlet-builtin.json");
  assert.match(basalt.templateNameMap["en-US"] ?? "", /Basalt/u);

  const config = basalt.config.toJSON();
  assert.equal(config.api?.type, "openai-chat-completions");
  assert.equal(config.api?.baseUrl, undefined, "Basalt must NEVER prefill or guess a default port/URL");
  assert.equal(config.access?.type, "api-key");
  assert.equal(config.access?.apiKeyRequired, undefined);
  assert.match(config.access?.apiKeyHint ?? "", /explicit local or LAN URL/iu);
  assert.deepEqual(config.builtinModelIds, []);
  assert.deepEqual(config.logo, { type: "builtin", key: "local-runtime" });

  // Zero port-guessing: Basalt must never be probed in LOCAL_RUNTIME_CANDIDATES.
  assert.equal(
    LOCAL_RUNTIME_CANDIDATES.some(
      (candidate) =>
        candidate.templateId.toLowerCase().includes("basalt") ||
        candidate.name.toLowerCase().includes("basalt"),
    ),
    false,
    "Basalt must never appear in loopback/LAN auto-probe candidates",
  );

  assert.equal(formatProviderDisplayName("basalt"), "Basalt");
  assert.equal(formatProviderDisplayName("llama-swap"), "llama-swap");
});
