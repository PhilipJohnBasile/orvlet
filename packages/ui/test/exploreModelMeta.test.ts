// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { buildCuratedExploreEntries } from "../src/settings/model-library/curatedExploreEntries.js";
import {
  extractReadmeSummary,
  formatExactCount,
  formatParameterScale,
  formatRelativeAge,
  hubModelWebUrl,
  inferModelArchitecture,
  inferModelCapabilities,
  isVerifiedPublisher,
  offloadFitSummary,
} from "../src/settings/model-library/exploreModelMeta.js";
import { parseModelCardBlocks } from "../src/settings/model-library/ModelCardMarkdown.js";

test("extractReadmeSummary strips frontmatter, badges, HTML, and extracts first prose paragraph", () => {
  const card = `---
license: apache-2.0
tags:
  - mlx
---
[![License](https://img.shields.io/badge/license-apache-blue)](https://example.com)
# Qwen3.8 27B

<div>banner</div>

**Qwen3.8 27B** is a compact, deployment-friendly dense vision-language model built on the \`qwen3.5\` architecture.

## Highlights
- Strong tool calling
`;
  const summary = extractReadmeSummary(card);
  assert.equal(
    summary,
    "Qwen3.8 27B is a compact, deployment-friendly dense vision-language model built on the qwen3.5 architecture.",
  );
});

test("parseModelCardBlocks parses headings, paragraphs, lists, tables, blockquotes, and fenced code", () => {
  const markdown = `# Title

Intro paragraph with **bold** and \`inline\`.

## Highlights
- First point
- Second point

| Quant | Size |
| --- | --- |
| 4-bit | 16.1 GB |

> Fast on Apple Silicon

\`\`\`bash
orvlet run qwen3
\`\`\`
`;
  const blocks = parseModelCardBlocks(markdown);
  assert.deepEqual(
    blocks.map((block) => block.type),
    ["heading", "paragraph", "heading", "list", "table", "quote", "code"],
  );
  const table = blocks[4];
  assert.equal(table?.type, "table");
  if (table?.type === "table") {
    assert.deepEqual(table.headers, ["Quant", "Size"]);
    assert.deepEqual(table.rows, [["4-bit", "16.1 GB"]]);
  }
});

test("hubModelWebUrl builds exact Hugging Face and ModelScope URLs", () => {
  assert.equal(hubModelWebUrl("Qwen/Qwen3-8B-MLX-4bit", "huggingface"), "https://huggingface.co/Qwen/Qwen3-8B-MLX-4bit");
  assert.equal(hubModelWebUrl("Qwen/Qwen3-8B-MLX-4bit", "modelscope"), "https://modelscope.cn/models/Qwen/Qwen3-8B-MLX-4bit");
});

test("capability, architecture, parameter scale, publisher, and relative age helpers normalize HF & ModelScope metadata", () => {
  assert.deepEqual(
    inferModelCapabilities({
      id: "mlx-community/Qwen3.5-27B-VL-4bit",
      pipelineTag: "image-text-to-text",
      tags: ["mlx", "reasoning"],
    }),
    ["vision", "tools", "reasoning"],
  );
  assert.equal(inferModelArchitecture({ id: "mlx-community/Qwen3.8-27B-4bit" }), "qwen3.8");
  assert.equal(inferModelArchitecture({ id: "custom/model", architecture: "Qwen3ForCausalLM" }), "qwen3");
  assert.equal(formatParameterScale(27_400_000_000, "qwen/qwen3.8-27b"), "27B");
  assert.equal(formatParameterScale(null, "mlx-community/Qwen3-30B-A3B-4bit"), "30B A3B");
  assert.equal(formatParameterScale(null, "google/gemma-4-E4B"), "E4B");
  assert.equal(isVerifiedPublisher("mlx-community"), true);
  assert.equal(isVerifiedPublisher("random-user"), false);
  assert.equal(formatExactCount(872_724), "872,724");

  const now = Date.parse("2026-11-19T12:00:00Z");
  assert.equal(formatRelativeAge("2026-08-18T12:00:00Z", now), "93 days ago");
  assert.equal(formatRelativeAge("2026-11-19T09:00:00Z", now), "3 hours ago");
});

test("offloadFitSummary maps memory fit levels to crisp offload labels", () => {
  const gib = 1024 ** 3;
  const fits = offloadFitSummary(
    { level: "fits", requiredBytes: 18 * gib, share: 0.14 } as never,
    128 * gib,
  );
  assert.equal(fits.label, "Full GPU offload");
  assert.equal(fits.tone, "emerald");

  const tight = offloadFitSummary(
    { level: "tight", requiredBytes: 28 * gib, share: 0.87 } as never,
    32 * gib,
  );
  assert.equal(tight.tone, "amber");

  const large = offloadFitSummary(
    { level: "too-large", requiredBytes: 72 * gib, share: 2.25 } as never,
    32 * gib,
  );
  assert.equal(large.tone, "rose");
});

test("buildCuratedExploreEntries provides local picks spanning Hugging Face and ModelScope", () => {
  const entries = buildCuratedExploreEntries();
  assert.ok(entries.length >= 6);
  assert.ok(entries.some((entry) => entry.source === "huggingface"));
  assert.ok(entries.some((entry) => entry.source === "modelscope"));
});
