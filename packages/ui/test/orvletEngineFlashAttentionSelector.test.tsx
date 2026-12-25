import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { EngineLoadOptions } from "../src/settings/local-models/EngineLoadOptions.js";
import { orvletEngineModelSchema } from "@orvlet/shared/orvlet-engine";
import { DEFAULT_ENGINE_LOAD_CHOICES } from "../src/settings/local-models/engineRuntimeShared.js";

const model = orvletEngineModelSchema.parse({
  id: "local/fixture", name: "Fixture", source: "orvlet", format: "gguf", kind: "chat",
  path: "/tmp/fixture.gguf", sizeBytes: 4096, readiness: "Ready",
});

test("Orvlet Engine Load options exposes KV precision and flash attention controls", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <EngineLoadOptions
        choices={DEFAULT_ENGINE_LOAD_CHOICES}
        model={model}
        installedModels={[model]}
        loadNote={null}
        onChange={() => {}}
      />,
    ));

    const kvCache = container.querySelector<HTMLButtonElement>('[aria-label="Key/value cache"]');
    const flashAttention = container.querySelector<HTMLButtonElement>('[aria-label="Flash attention"]');
    assert.ok(kvCache, "the Local models load options render the cache precision selector");
    assert.ok(flashAttention, "the Local models load options render a flash attention selector");
    assert.equal(kvCache.querySelector('[data-slot="select-value"]')?.textContent, "16-bit");
    assert.equal(flashAttention.querySelector('[data-slot="select-value"]')?.textContent, "Automatic");
  } finally {
    await act(async () => root.unmount());
  }
});
