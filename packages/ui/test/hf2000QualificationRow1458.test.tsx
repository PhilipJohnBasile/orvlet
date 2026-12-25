// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/hf2000QualificationRow1458.test.tsx
// Row 1458 gate 3: the Model library shows the frozen HF2000 audit's qualification
// state and reason for audited repositories (specs/hf2000-model-library-qualification-row1458.md).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { OrvletEngineSearchResult } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { BrowseTab } from "../src/settings/model-library/BrowseTab.js";
import {
  describeHf2000Qualification,
  hf2000QualificationForRepository,
} from "../src/settings/model-library/hf2000Qualification.js";

test("lookup returns the recorded state and reason for accepted, not-verified and gated entries", () => {
  const accepted = hf2000QualificationForRepository("openai/clip-vit-base-patch32")!;
  assert.equal(accepted.rank, 13);
  assert.equal(accepted.state, "accepted");
  assert.equal(accepted.revision, "3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268");
  assert.equal(accepted.gated, false);

  // Matching is case-insensitive.
  const notVerified = hf2000QualificationForRepository("BAAI/BGE-M3")!;
  assert.equal(notVerified.rank, 7);
  assert.equal(notVerified.state, "not-verified");
  assert.match(notVerified.reason, /revision|configuration/iu);
  assert.match(describeHf2000Qualification(notVerified), /has not verified this checkpoint for native use/u);

  const gated = hf2000QualificationForRepository("meta-llama/Llama-3.2-1B-Instruct")!;
  assert.equal(gated.state, "not-verified");
  assert.equal(gated.gated, true);
  assert.match(gated.reason, /^Gated repository \(manual approval\)/u);

  const helper = hf2000QualificationForRepository("sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2")!;
  assert.equal(helper.state, "verified-native-helper");

  assert.equal(hf2000QualificationForRepository("nobody/unaudited-model"), undefined);
});

const license: OrvletEngineSearchResult["license"] = {
  category: "permissive",
  requiresAcceptance: false,
  summary: "Test license",
};

const GIB = 1024 ** 3;

function result(id: string): OrvletEngineSearchResult {
  return {
    source: "huggingface",
    id,
    author: id.split("/")[0]!,
    format: "mlx",
    downloads: 1,
    likes: 0,
    gated: "false",
    license,
    tags: [],
    // Row 2454: Browse opens on quantized models that comfortably fit this Mac, so a row the
    // badge can appear on must be a quantized comfortable fit with a KV estimate.
    quantization: "4-bit",
    weightBytes: 1 * GIB,
    parameterCount: 1_000_000_000,
    contextTokens: 32_768,
  };
}

test("a Browse row shows the frozen qualification badge; an unaudited row shows none", async () => {
  const results = [result("BAAI/bge-m3"), result("nobody/unaudited-model")];
  const services = {
    providerSettingsService: {
      // The Library tab's model trio card reads the provider settings view; these tests do not exercise it.
      onDidChange: () => ({ dispose() {} }),
      getView: () => new Promise(() => {}),
      async searchOrvletEngineModels() {
        return results;
      },
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(
          ServiceProvider,
          { services },
          createElement(BrowseTab, {
            models: [],
            downloads: [],
            memoryTotalBytes: 32 * GIB,
            onDownloadStarted: () => undefined,
            estimateContext: 8_192,
            onEstimateContextChange: () => undefined,
          }),
        ),
      ),
    );
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="model-library-search"]')!.click());
    const rows = [...container.querySelectorAll<HTMLElement>('[data-testid="model-library-result"]')];
    assert.equal(rows.length, 2);
    const badge = rows[0]!.querySelector('[data-testid="model-library-qualification"]');
    assert.ok(badge, "audited row carries the qualification badge");
    assert.match(badge.textContent ?? "", /HF2000 rank 7: Not verified/u);
    assert.ok(badge.getAttribute("title"), "badge title carries the recorded reason");
    assert.equal(rows[1]!.querySelector('[data-testid="model-library-qualification"]'), null);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
