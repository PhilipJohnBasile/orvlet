// Tests for Model library → Browse discovery UX: URL/repo parsing, quick-discover chips,
// filter recovery, and curated collection shelf organization.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/browseDiscovery.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { parseHubQueryInput, BROWSE_QUICK_SEARCHES } from "../src/settings/model-library/browseDiscovery.js";

test("parseHubQueryInput parses Hugging Face URLs, ModelScope URLs, owner/repo IDs, and free text", () => {
  assert.deepEqual(
    parseHubQueryInput("https://huggingface.co/mlx-community/Qwen3-8B-4bit/tree/main"),
    { query: "mlx-community/Qwen3-8B-4bit", source: "huggingface", directRepo: "mlx-community/Qwen3-8B-4bit" },
  );
  assert.deepEqual(
    parseHubQueryInput("https://hf-mirror.com/bartowski/Llama-3.2-3B-Instruct-GGUF"),
    {
      query: "bartowski/Llama-3.2-3B-Instruct-GGUF",
      source: "huggingface",
      directRepo: "bartowski/Llama-3.2-3B-Instruct-GGUF",
    },
  );
  assert.deepEqual(
    parseHubQueryInput("https://modelscope.cn/models/Qwen/Qwen3-8B-MLX-4bit/summary"),
    { query: "Qwen/Qwen3-8B-MLX-4bit", source: "modelscope", directRepo: "Qwen/Qwen3-8B-MLX-4bit" },
  );
  assert.deepEqual(parseHubQueryInput("mlx-community/Qwen3-8B-4bit"), {
    query: "mlx-community/Qwen3-8B-4bit",
    directRepo: "mlx-community/Qwen3-8B-4bit",
  });
  assert.deepEqual(parseHubQueryInput("Qwen3 4-bit"), { query: "Qwen3 4-bit" });
  assert.deepEqual(parseHubQueryInput("   "), { query: "" });
});

test("BROWSE_QUICK_SEARCHES provides unique presets covering trending, popular families, vision, embeddings, and small models", () => {
  const ids = BROWSE_QUICK_SEARCHES.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, "quick-search preset ids are unique");
  assert.ok(ids.includes("trending"));
  assert.ok(ids.includes("qwen3"));
  assert.ok(ids.includes("vision"));
  assert.ok(ids.includes("embeddings"));
  assert.ok(ids.includes("small"));
});
