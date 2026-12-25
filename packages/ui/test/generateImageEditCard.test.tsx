// The GenerateImage transcript card for an image edit (specs/orvlet-engine-image-editing.md): the
// card names the source and mask, labels the call as an edit, and shows the source beside the result.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskChatToolCallTreeNode } from "../src/lib/toolCallTree.js";
import { ToolCallBlock } from "../src/ToolCallBlocks.js";
import {
  describeImageEdit,
  readGenerateImageInput,
} from "../src/ToolCallBlocks/renderers/generateImageView.js";
import { GenerateImageToolCallBlock } from "../src/ToolCallBlocks/renderers/generate-image.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

const FLUX_REFUSAL =
  "GenerateImage failed: 'black-forest-labs/FLUX.1-schnell' supports text-to-image generation only. Choose a Stable Diffusion 1.x/2.x image model to edit a source image.";

function imageCall(input: Record<string, unknown>, output: string): TaskChatToolCallTreeNode {
  return {
    toolCall: {
      toolId: `generate-image-${String(input.path)}`,
      toolName: "GenerateImage",
      kind: "other",
      title: "GenerateImage",
      input,
      output,
      status: "completed",
      raw: {},
    },
    childToolCalls: [],
  } as unknown as TaskChatToolCallTreeNode;
}

function render(node: TaskChatToolCallTreeNode): string {
  return renderToStaticMarkup(
    createElement(OrvletIntlProvider, null, createElement(ToolCallBlock, { toolCallNode: node, workspacePath: "/work/project" })),
  );
}

const saved = (path: string) =>
  `Saved a 256×256 PNG to ${path} (model segmind/tiny-sd, seed 42, 4 steps, 0.5 s). The user sees it in the transcript.`;

test("a masked edit is labeled as an edit, names its inputs and shows before and after", () => {
  const html = render(
    imageCall(
      { prompt: "a red apple in the middle", path: "art/edited.png", source_path: "art/photo.png", mask_path: "art/mask.png", strength: 0.6 },
      saved("art/edited.png"),
    ),
  );
  assert.match(html, /Edited image/u);
  assert.doesNotMatch(html, /Generated image/u);
  assert.match(html, /data-testid="generate-image-edit"[^>]*>Source art\/photo\.png · mask art\/mask\.png \(white areas change\) · strength 0\.6</u);
  assert.match(html, /data-testid="generate-image-before-after"/u);
  assert.match(html, />Before</u);
  assert.match(html, />After</u);
  assert.match(html, /art\/edited\.png/u);
});

test("an unmasked edit says the whole image changes", () => {
  const html = render(imageCall({ prompt: "warmer", path: "art/warm.png", source_path: "art/photo.png" }, saved("art/warm.png")));
  assert.match(html, /Source art\/photo\.png · whole image</u);
  assert.match(html, /data-testid="generate-image-before-after"/u);
});

test("a refused edit shows the engine's reason and its inputs, without a before/after pair", () => {
  const node = imageCall(
    { prompt: "replace the middle", path: "art/flux.png", source_path: "art/photo.png", mask_path: "art/mask.png" },
    FLUX_REFUSAL,
  );
  const summary = render(node);
  assert.match(summary, /Image edit</u);
  assert.doesNotMatch(summary, /Edited image/u);
  // The expanded card (the user opens it).
  const html = renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(GenerateImageToolCallBlock, {
        toolCallNode: node,
        isRunning: false,
        statusLabel: "Completed",
        workspacePath: "/work/project",
        forceOpen: true,
      } as never),
    ),
  );
  assert.match(html, /supports text-to-image generation only/u);
  assert.match(html, /Source art\/photo\.png · mask art\/mask\.png/u);
  assert.doesNotMatch(html, /generate-image-before-after/u);
});

test("text-to-image keeps the generated-image card", () => {
  const html = render(imageCall({ prompt: "a fox", path: "art/fox.png" }, saved("art/fox.png")));
  assert.match(html, /Generated image/u);
  assert.doesNotMatch(html, /generate-image-edit/u);
  assert.doesNotMatch(html, /generate-image-before-after/u);
});

test("edit fields are read only with a source path", () => {
  assert.deepEqual(readGenerateImageInput({ input: { prompt: "x", path: "a.png", mask_path: "m.png", strength: 0.5 }, raw: {} } as never), {
    prompt: "x",
    path: "a.png",
  });
  assert.equal(describeImageEdit({ prompt: "x" }), undefined);
  assert.equal(
    describeImageEdit(readGenerateImageInput({ input: JSON.stringify({ prompt: "x", path: "a.png", source_path: "s.png" }), raw: {} } as never)),
    "Source s.png · whole image",
  );
});
