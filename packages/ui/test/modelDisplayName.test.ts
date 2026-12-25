import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  formatModelDisplayName,
  formatModelNamespace,
  formatProviderDisplayName,
  isFilesystemModelId,
} from "@orvlet/shared";
import { formatProviderModelLabel } from "../src/v4/composer/modelTriggerDisplay.ts";
import { resolveBrandMarkKind } from "../src/components/ui/modelBrandMarks.tsx";
import { ModelBrandTile, ModelMark, ProviderMark } from "../src/components/ui/ModelMark.tsx";
import { ProviderLogo } from "../src/settings/model-provider-section/ProviderLogo.tsx";

test("a model file path shows as its file name without the extension", () => {
  assert.equal(
    formatModelDisplayName(
      "/Users/me/.cache/huggingface/hub/models--unsloth--Qwen3.5-4B-MTP-GGUF/snapshots/86835bf9/Qwen3.5-4B-UD-Q4_K_XL.gguf",
    ),
    "Qwen3.5-4B-UD-Q4_K_XL",
  );
  assert.equal(formatModelDisplayName("~/models/llama-3.2-1b.Q4_K_M.gguf"), "llama-3.2-1b.Q4_K_M");
  assert.equal(formatModelDisplayName("C:\\models\\phi-4.safetensors"), "phi-4");
  assert.equal(formatModelDisplayName("/opt/models/mlx-community/Qwen3-8B-4bit"), "Qwen3-8B-4bit");
});

test("multi-segment library, engine, Hugging Face, and OpenRouter paths show clean model names", () => {
  assert.equal(
    formatModelDisplayName("unsloth/Qwen3.5-4B-MTP-GGUF/Qwen3.5-4B-UD-Q4_K_XL.gguf"),
    "Qwen3.5-4B-UD-Q4_K_XL",
  );
  assert.equal(
    formatModelDisplayName(
      "library/my-models/Example-Lab/GGUF/0d40066f3ef850f7dde9b87bc562ac475ea6640db9e5ba83e54a09fee6c2665b/qwen2.5-0.5b-instruct-q4_k_m.gguf",
    ),
    "qwen2.5-0.5b-instruct-q4_k_m",
  );
  assert.equal(
    formatModelDisplayName(
      "library/my-models/mistral-large-4-1t-a52b-ud-iq1_s/Mistral-Large-4-1T-A52B-UD-IQ1_S-00001-of-00006.gguf",
    ),
    "Mistral-Large-4-1T-A52B-UD-IQ1_S",
  );
  assert.equal(formatModelDisplayName("orvlet/mlx-community--Qwen3-8B-4bit"), "Qwen3-8B-4bit");
  assert.equal(
    formatModelDisplayName("orvlet/Youssofal--Qwen3.8-27B-MTPLX-Optimized-Speed"),
    "Qwen3.8-27B-MTPLX-Optimized-Speed",
  );
  assert.equal(
    formatModelDisplayName("library/my-models/Example-Lab/prism-ml--Ternary-Bonsai-2-27B-mlx-2bit"),
    "Ternary-Bonsai-2-27B-mlx-2bit",
  );
  assert.equal(formatModelDisplayName("bartowski/Llama-3.2-1B-Instruct-GGUF:Q4_K_M"), "Llama-3.2-1B-Instruct-GGUF:Q4_K_M");
  assert.equal(formatModelDisplayName("hf.co/unsloth/DeepSeek-R1-GGUF:Q4_K_M"), "DeepSeek-R1-GGUF:Q4_K_M");
  assert.equal(formatModelDisplayName("mlx-community/Qwen3-8B-4bit"), "Qwen3-8B-4bit");
  assert.equal(formatModelDisplayName("anthropic/claude-fable-5.1"), "claude-fable-5.1");
  assert.equal(formatModelNamespace("unsloth/Qwen3.5-4B-MTP-GGUF/Qwen3.5-4B-UD-Q4_K_XL.gguf"), "unsloth");
  assert.equal(formatModelNamespace("orvlet/mlx-community--Qwen3-8B-4bit"), "mlx-community");
});

test("plain model ids are unchanged and non-filesystem paths are distinguished", () => {
  for (const id of ["qwen3.8:27b-nvfp4", "gpt-5.5", "claude-opus-5"]) {
    assert.equal(formatModelDisplayName(id), id);
    assert.equal(isFilesystemModelId(id), false);
  }
  assert.equal(isFilesystemModelId("mlx-community/Qwen3-8B-4bit"), false);
  assert.equal(isFilesystemModelId("/opt/models/Qwen3-8B-4bit"), true);
});

test("provider labels format clean provider and model names without slash paths", () => {
  assert.equal(formatProviderDisplayName("orvlet-engine"), "Orvlet Engine");
  assert.equal(formatProviderDisplayName("apple-foundation-models"), "Apple Foundation Models");
  assert.equal(formatProviderDisplayName("google-gemini"), "Google Gemini");
  assert.equal(formatProviderDisplayName("opencode-zen-responses"), "OpenCode Zen");
  assert.equal(formatProviderModelLabel("llama.cpp", "/Users/me/models/Qwen3.5-4B.gguf"), "llama.cpp · Qwen3.5-4B");
  assert.equal(
    formatProviderModelLabel("orvlet-engine", "unsloth/Qwen3.5-4B-MTP-GGUF/Qwen3.5-4B-UD-Q4_K_XL.gguf"),
    "Orvlet Engine · Qwen3.5-4B-UD-Q4_K_XL",
  );
  assert.equal(formatProviderModelLabel(undefined, "qwen3.8:27b-nvfp4"), "qwen3.8:27b-nvfp4");
});

test("providers and models resolve to real brand logos across cloud and local catalogs", () => {
  assert.equal(resolveBrandMarkKind({ label: "orvlet/mlx-community--Qwen3-8B-4bit", providerLabel: "Orvlet Engine" }), "qwen");
  assert.equal(resolveBrandMarkKind({ label: "orvlet/mlx-community--gemma-3-1b-it-4bit", providerLabel: "Orvlet Engine" }), "gemma");
  assert.equal(resolveBrandMarkKind({ label: "bartowski/Llama-3.2-1B-Instruct-GGUF/Llama-3.2-1B-Instruct-Q4_K_M.gguf" }), "llama");
  assert.equal(resolveBrandMarkKind({ label: "library/my-models/mistral-large-4/Mistral-Large-4-00001-of-00006.gguf" }), "mistral");
  assert.equal(resolveBrandMarkKind({ label: "orvlet/HuggingFaceTB--SmolVLM-256M-Instruct" }), "huggingface");
  assert.equal(resolveBrandMarkKind({ label: "orvlet/mlx-community--OLMoE-1B-7B-0125-Instruct-4bit" }), "allenai");
  assert.equal(resolveBrandMarkKind({ label: "LiquidAI/LFM2-24B-A2B-MLX-4bit" }), "liquid");
  assert.equal(resolveBrandMarkKind({ label: "prism-ml/Ternary-Bonsai-2-27B-mlx-2bit" }), "bonsai");
  assert.equal(resolveBrandMarkKind({ label: "RecursiveSI/flint-int4" }), "recursive");
  assert.equal(resolveBrandMarkKind({ label: "Nanbeige/Nanbeige4.3-33B-4bit" }), "nanbeige");
  assert.equal(resolveBrandMarkKind({ label: "anthropic/claude-fable-5.1", providerLabel: "OpenRouter" }), "claude");
  assert.equal(resolveBrandMarkKind({ label: "openai/gpt-6-astra", providerLabel: "OpenRouter" }), "openai");
  assert.equal(resolveBrandMarkKind({ label: "Set up a model" }), "placeholder");

  for (const [templateId, expected] of [
    ["google-gemini", "gemini"],
    ["mistral", "mistral"],
    ["ollama", "ollama"],
    ["lm-studio", "lmstudio"],
    ["vllm", "vllm"],
    ["apple-foundation-models", "apple"],
    ["orvlet-engine", "orvlet"],
    ["groq", "groq"],
    ["together", "together"],
    ["fireworks", "fireworks"],
    ["cerebras", "cerebras"],
    ["hugging-face", "huggingface"],
    ["modelscope", "modelscope"],
    ["nvidia-nim", "nvidia"],
    ["zai", "zhipu"],
    ["bigmodel", "zhipu"],
    ["meta-muse", "llama"],
  ] as const) {
    assert.equal(
      resolveBrandMarkKind({ label: templateId, preferProviderLogo: true }),
      expected,
      `expected ${templateId} to resolve to ${expected}`,
    );
  }

  // SSR render smoke check: ProviderLogo, ProviderMark, and ModelMark render cleanly with decorative
  // markup. Kinds without recorded artwork draw the neutral monogram (specs/provider-neutral-models.md,
  // "Brand marks and monograms"): no image file, no data URL, no brand colour.
  const qwenDarkHtml = renderToStaticMarkup(createElement(ModelMark, { label: "orvlet/mlx-community--Qwen3-8B-4bit" }));
  assert.match(qwenDarkHtml, /data-model-mark="qwen"/u);
  assert.match(qwenDarkHtml, /data-brand-monogram="Q"/u);
  assert.match(qwenDarkHtml, /aria-hidden="true"/u);
  const qwenLightHtml = renderToStaticMarkup(
    createElement(ModelMark, { label: "orvlet/mlx-community--Qwen3-8B-4bit", surface: "light" }),
  );
  assert.equal(qwenLightHtml, qwenDarkHtml, "the monogram is the same on every surface");

  const geminiHtml = renderToStaticMarkup(
    createElement(ProviderLogo, { templateId: "google-gemini", label: "Google Gemini" }),
  );
  assert.match(geminiHtml, /data-provider-logo="gemini"/u);
  assert.match(geminiHtml, /data-brand-monogram="G"/u);

  const openRouterHtml = renderToStaticMarkup(
    createElement(ProviderMark, { logo: { type: "builtin", key: "openrouter" }, label: "OpenRouter" }),
  );
  assert.match(openRouterHtml, /data-model-mark="openrouter"/u);
  assert.match(openRouterHtml, /data-brand-monogram="O"/u);

  const hfHtml = renderToStaticMarkup(createElement(ModelMark, { label: "orvlet/HuggingFaceTB--SmolVLM-256M-Instruct" }));
  assert.match(hfHtml, /data-brand-monogram="HF"/u);

  const appleHtml = renderToStaticMarkup(createElement(ProviderLogo, { templateId: "apple-foundation-models", label: "Apple" }));
  assert.match(appleHtml, /data-brand-monogram="A"/u, "the Apple row draws a monogram, not a logo path");

  const customHtml = renderToStaticMarkup(createElement(ModelMark, { label: "acme/zephyr-7b" }));
  assert.match(customHtml, /data-model-mark="generic"/u);
  assert.match(customHtml, /data-brand-monogram="A"/u);

  // The recorded T3 agent geometry still draws for Claude and OpenAI.
  const claudeHtml = renderToStaticMarkup(createElement(ModelMark, { label: "anthropic/claude-fable-5.1" }));
  assert.match(claudeHtml, /<path/u);
  assert.doesNotMatch(claudeHtml, /data-brand-monogram/u);

  for (const html of [qwenDarkHtml, geminiHtml, openRouterHtml, hfHtml, appleHtml, customHtml, claudeHtml]) {
    assert.doesNotMatch(html, /<img|provider-icons|\.png|data:image/u);
  }
});

test("usage statistics label a file-path model by its file name", async () => {
  const { buildAppUsageModelPieChartViewModel } = await import(
    "../src/settings/usage-stats/appUsageModelPieChartViewModel.ts"
  );
  const intl = { formatMessage: ({ id }: { id: string }) => id };
  const snapshot = {
    models: [
      { modelId: "/Users/me/models/Qwen3.5-4B-UD-Q4_K_XL.gguf", totalTokens: 10 },
      { modelId: "qwen3.8:27b", totalTokens: 5 },
      { modelId: null, totalTokens: 1 },
    ],
  } as unknown as Parameters<typeof buildAppUsageModelPieChartViewModel>[0]["snapshot"];
  const labels = buildAppUsageModelPieChartViewModel({ intl, snapshot }).chartData.map((slice) => slice.label);
  assert.deepEqual(labels, ["Qwen3.5-4B-UD-Q4_K_XL", "qwen3.8:27b", "settings.usage.unknownModel"]);
});

test("model menu items show the short name and keep the full file-path id on hover", async () => {
  const { buildRegistryModelSelectGroups, modelDisplayNameFields } = await import("../src/lib/modelSelectionGroups.ts");
  const path = "/Users/me/models/Qwen3.5-4B-UD-Q4_K_XL.gguf";
  assert.deepEqual(modelDisplayNameFields(path), { name: "Qwen3.5-4B-UD-Q4_K_XL", title: path });
  assert.deepEqual(modelDisplayNameFields("qwen3.8:27b-nvfp4"), { name: "qwen3.8:27b-nvfp4" });
  const view = {
    providers: [
      {
        providerId: "llama",
        providerName: "llama.cpp",
        config: { api: { type: "openai-chat-completions" } },
        models: [
          { modelId: path, config: {} },
          { modelId: "qwen3.8:27b-nvfp4", config: {} },
        ],
      },
    ],
  } as unknown as Parameters<typeof buildRegistryModelSelectGroups>[1];
  const [group] = buildRegistryModelSelectGroups("orvlet", view);
  assert.equal(group?.items[0]?.name, "Qwen3.5-4B-UD-Q4_K_XL");
  assert.equal(group?.items[0]?.title, path);
  assert.equal(group?.items[1]?.name, "qwen3.8:27b-nvfp4");
  assert.equal(group?.items[1]?.title, undefined);
});

test("the ListModels tool card labels a file-path model by its file name", async () => {
  const { listModelsRowLabel } = await import("../src/ToolCallBlocks/renderers/list-models.tsx");
  assert.equal(listModelsRowLabel({ modelId: "/opt/models/phi-4.gguf" }), "phi-4");
  assert.equal(listModelsRowLabel({ modelId: "qwen3:8b" }), "qwen3:8b");
});

test("the composer trigger is empty, never Set up a model, while the model list is loading", async () => {
  const { resolveComposerModelTriggerDisplay } = await import("../src/chat-input-toolbar/modelSelection.ts");
  const base = {
    rawModelValue: "",
    modelGroups: [],
    showManageModelsAction: true,
    manageModelsLabel: "Set up a model",
  };
  assert.deepEqual(resolveComposerModelTriggerDisplay({ ...base, modelListLoaded: false }), {
    value: undefined,
    placeholder: "",
  });
  // Loaded and truly empty: the setup entry.
  assert.deepEqual(resolveComposerModelTriggerDisplay({ ...base, modelListLoaded: true }), {
    value: undefined,
    placeholder: "Set up a model",
  });
});

test("a monogram adds no text to the item it sits in (typeahead, find and copy see only the name)", async () => {
  const { BrandMonogram } = await import("../src/components/ui/BrandMonogram.tsx");
  const html = renderToStaticMarkup(
    createElement("div", { role: "option" }, createElement(BrandMonogram, { name: "ModelScope", className: "size-4" }), "ModelScope"),
  );
  assert.match(html, /data-brand-monogram="M"/u);
  assert.match(html, /aria-hidden="true"/u);
  // Strip the markup: the only text left is the name; the letter lives in an attribute for `::before`.
  assert.equal(html.replace(/<[^>]*>/gu, ""), "ModelScope");
});

test("library tiles keep one frame and no initials in searchable text", () => {
  for (const label of ["acme/zephyr-7b", "Qwen 3"]) {
    const tile = renderToStaticMarkup(createElement(ModelBrandTile, { label }));
    assert.equal(tile.replace(/<[^>]*>/gu, ""), "");
    assert.equal((tile.match(/\bborder border-border\b/gu) ?? []).length, 1);
    assert.match(tile, /data-brand-monogram=/u);
  }
  const logo = renderToStaticMarkup(createElement(ProviderLogo, { label: "Qwen" }));
  assert.match(logo, /\bsize-4\b/u);
});

test("a terminal monogram preserves agent identity and its accessible name", async () => {
  const { TerminalAgentIcon } = await import("../src/terminal/terminalAgentIcon.js");
  const icon = renderToStaticMarkup(createElement(TerminalAgentIcon, { agent: "antigravity" }));
  assert.match(icon, /data-agent="antigravity"/u);
  assert.match(icon, /data-testid="terminal-tab-agent-icon"/u);
  assert.match(icon, /aria-label="Antigravity CLI"/u);
  assert.match(icon, /inline-flex/u, "the monogram has a box even outside a flex parent");
  assert.match(icon, /role="img"/u);
  assert.doesNotMatch(icon, /^<span[^>]*aria-hidden="true"/u);
});
