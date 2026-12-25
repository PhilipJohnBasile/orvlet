// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3305: CPU unit tests for version-keyed persistent ACP learned model options cache.
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExternalAgentOption } from "@orvlet/contracts";
import {
  acpAgentVersionOf,
  acpModelsToDiscover,
  createAcpLearnedModelOptionsStore,
  extractCurrentModelLearnedOptions,
  withAcpLearnedModelOptions,
} from "../src/external-agent/acp-options-wire.js";

const highLowReasoning: ExternalAgentOption = {
  id: "thought_level",
  name: "Reasoning effort",
  category: "thought_level",
  currentValue: "high",
  values: [
    { id: "low", name: "Low" },
    { id: "medium", name: "Medium" },
    { id: "high", name: "High" },
  ],
};

const maxReasoning: ExternalAgentOption = {
  ...highLowReasoning,
  values: [...highLowReasoning.values, { id: "max", name: "Max" }],
};

test("row3305: persists learned model options with 0600 permissions and invalidates cache on binary version or binding change", async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), "orvlet-acp-learned-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  const binding = {
    agentId: "codex",
    command: "/usr/local/bin/codex-acp",
    args: ["--stdio"],
  };

  // 1. Learn before version is known, then confirm version 0.9.1 -> persisted atomically as 0600.
  const store1 = await createAcpLearnedModelOptionsStore({
    cacheDir,
    instanceKey: "codex-default",
    binding,
  });
  await store1.learn("gpt-5.4", [highLowReasoning], "live");
  await store1.setVersion("0.9.1");
  assert.equal(store1.get().get("gpt-5.4")?.[0]?.values.length, 3);
  const mode = (await stat(store1.filePath)).mode & 0o777;
  assert.equal(mode, 0o600);

  // 2. Restart with the SAME binary version (0.9.1): cached options hydrate after setVersion("0.9.1").
  const store2 = await createAcpLearnedModelOptionsStore({
    cacheDir,
    instanceKey: "codex-default",
    binding,
  });
  assert.equal(store2.get().size, 0, "disk cache stays staged until running binary version is verified");
  await store2.setVersion("0.9.1");
  assert.deepEqual(store2.get().get("gpt-5.4"), [highLowReasoning]);

  // Discovered options never overwrite an existing live entry; live options DO replace it.
  await store2.learn("gpt-5.4", [maxReasoning], "discovered");
  assert.equal(store2.get().get("gpt-5.4")?.[0]?.values.length, 3);
  await store2.learn("gpt-5.4", [maxReasoning], "live");
  assert.equal(store2.get().get("gpt-5.4")?.[0]?.values.length, 4);

  // 3. Upgrade binary to 0.9.2: stale 0.9.1 cached options are invalidated, while live run options stay!
  const store3 = await createAcpLearnedModelOptionsStore({
    cacheDir,
    instanceKey: "codex-default",
    binding,
  });
  await store3.learn("o4-mini", [highLowReasoning], "live");
  await store3.setVersion("0.9.2");
  assert.equal(store3.get().has("gpt-5.4"), false, "binary version bump invalidated old 0.9.1 entry");
  assert.equal(store3.get().has("o4-mini"), true, "options learned in this run before setVersion are preserved");

  // 4. Changing command/args binding invalidates stored cache even if version string matches.
  const store4 = await createAcpLearnedModelOptionsStore({
    cacheDir,
    instanceKey: "codex-default",
    binding: { ...binding, args: ["--stdio", "--profile=custom"] },
  });
  await store4.setVersion("0.9.2");
  assert.equal(store4.get().size, 0);

  // 5. Corrupt JSON on disk is tolerated without throwing.
  await writeFile(store4.filePath, "{corrupt", "utf8");
  const store5 = await createAcpLearnedModelOptionsStore({
    cacheDir,
    instanceKey: "codex-default",
    binding,
  });
  await store5.setVersion("0.9.2");
  assert.equal(store5.get().size, 0);
});

test("row3305: acp-options-wire extracts agent version, active model options, and orders discovery targets", () => {
  assert.equal(acpAgentVersionOf({ protocolVersion: 2, agentInfo: { name: "agy", version: " 2.4.1 " } }), "2.4.1");
  assert.equal(acpAgentVersionOf({ protocolVersion: 2 }), null);

  // Empty cold-start placeholder without explicit model select is ignored.
  assert.equal(
    extractCurrentModelLearnedOptions({
      models: { currentModelId: "claude-sonnet-4", availableModels: [{ modelId: "claude-sonnet-4", name: "Sonnet" }] },
    }),
    undefined,
  );

  // Explicit model select + thought_level configOption extracts only model-scoped options.
  const extracted = extractCurrentModelLearnedOptions({
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "grok-4.7",
        options: [{ value: "grok-4.7", name: "Grok 4.7" }],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "code",
        options: [{ value: "code", name: "Code" }],
      },
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ],
  });
  assert.equal(extracted?.modelId, "grok-4.7");
  assert.deepEqual(extracted?.options.map((o) => o.id), ["thought_level"]);

  const catalog = [
    { slug: "m-default", isDefault: true },
    { slug: "m-custom", isCustom: true },
    { slug: "m-hidden" },
    { slug: "m-advertised", options: [highLowReasoning] },
    { slug: "m-catalog" },
    { slug: "m-ordered" },
    { slug: "m-favorite" },
  ];
  const learned = new Map([["m-learned", [highLowReasoning]]]);
  assert.deepEqual(
    acpModelsToDiscover({
      models: [...catalog, { slug: "m-learned" }],
      learned,
      favorites: ["m-favorite"],
      modelOrder: ["m-ordered"],
      hiddenModels: ["m-hidden"],
    }),
    ["m-favorite", "m-ordered", "m-catalog"],
  );

  const merged = withAcpLearnedModelOptions(
    [{ slug: "m-learned" }, { slug: "m-custom", isCustom: true }],
    learned,
  );
  assert.equal(merged[0]?.options?.[0]?.id, "thought_level");
  assert.equal(merged[1]?.options, undefined);
});
