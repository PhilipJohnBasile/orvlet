// Tests for zero-VRAM NaturalLanguage fallback (specs/natural-language-fallback.md):
// wraps NLEmbedding.sentenceEmbedding(for:) + NLLanguageRecognizer and provides semantic document
// fallback in localFileSearchService without requiring an MLX/GGUF/CLIP embedding model.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createLocalFileSearchService } from "../packages/services/src/local-search/localFileSearchService.ts";
import {
  createNaturalLanguageHelperClient,
  createNaturalLanguageTextMeaningPort,
} from "../packages/services/src/node.ts";

const BUILT_NL_HELPER = resolve("packages/desktop/resources/natural-language/orvlet-natural-language");
const hasNlHelper = process.platform === "darwin" && existsSync(BUILT_NL_HELPER);

test("natural-language client degrades cleanly when helper binary is absent", async () => {
  const client = createNaturalLanguageHelperClient({ helperPath: null });
  assert.equal(await client.isAvailable(), false);
  assert.equal(await client.detectLanguage("Hello world"), null);
  assert.equal(await client.embed(["Hello world"]), null);
  assert.equal(await client.similarity("Hello", ["Hi"]), null);
  await client.dispose();
});

test(
  "built orvlet-natural-language detects languages, computes 512-dim unit embeddings, and ranks semantic matches",
  { skip: !hasNlHelper },
  async (t) => {
    const client = createNaturalLanguageHelperClient({ helperPath: BUILT_NL_HELPER });
    t.after(() => client.dispose());

    assert.equal(await client.isAvailable(), true);
    const en = await client.detectLanguage("Local semantic search on Apple Silicon without GPU memory.");
    assert.equal(en?.language, "en");
    assert.ok((en?.confidence ?? 0) > 0.8);

    const de = await client.detectLanguage("Das ist ein deutscher Beispielsatz fuer Spracherkennung.");
    assert.equal(de?.language, "de");
    assert.ok((de?.confidence ?? 0) > 0.8);

    const embedded = await client.embed(["Quarterly lighthouse renovation budget", "  "], { language: "auto" });
    assert.ok(embedded);
    assert.equal(embedded.language, "en");
    assert.equal(embedded.dimensions, 512);
    assert.equal(embedded.vectors[1], null);
    const v0 = embedded.vectors[0]!;
    const normSq = v0.reduce((sum, x) => sum + x * x, 0);
    assert.ok(Math.abs(normSq - 1) < 1e-5, `expected unit norm, got ${normSq}`);

    const sim = await client.similarity(
      "Quarterly lighthouse renovation budget",
      ["Financial plan for repairing the coastal beacon", "Chocolate chip cookie baking recipe"],
      { language: "en" },
    );
    assert.ok(sim);
    assert.ok(sim.scores[0]! > sim.scores[1]!, `expected related score ${sim.scores[0]} > unrelated ${sim.scores[1]}`);
  },
);

test(
  "localFileSearchService falls back to zero-VRAM NaturalLanguage document meaning search when no CLIP/MLX model is loaded",
  { skip: !hasNlHelper },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orvlet-nl-search-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const docsDir = join(root, "docs");
    await mkdir(docsDir, { recursive: true });
    await writeFile(
      join(docsDir, "beacon-plan.md"),
      "# Plan\nFinancial plan for repairing the coastal beacon.\n",
    );
    await writeFile(
      join(docsDir, "cookies.md"),
      "# Baking\nChocolate chip cookie baking recipe with vanilla and butter.\n",
    );

    const client = createNaturalLanguageHelperClient({ helperPath: BUILT_NL_HELPER });
    t.after(() => client.dispose());

    const service = createLocalFileSearchService({
      directory: join(root, "data"),
      meaning: {
        model: async () => ({ unavailable: "No image-text (CLIP) model is chosen." }),
        embed: async () => {
          throw new Error("Should not invoke CLIP when unavailable");
        },
      },
      textMeaning: createNaturalLanguageTextMeaningPort(client),
    });
    t.after(() => service.dispose());

    await service.setLocalSearchSettings({ enabled: true, folders: [docsDir] });
    await service.idle();

    const response = await service.searchLocalFiles({ query: "Quarterly lighthouse renovation budget" });
    assert.equal(response.meaningUsed, true);
    assert.equal(response.results[0]?.name, "beacon-plan.md");
    assert.ok(response.results[0]?.matchedBy.includes("meaning"));
  },
);
