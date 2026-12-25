// The GenerateImage transcript card in a real browser renderer (specs/orvlet-engine-image-editing.md,
// "Transcript"): an edit with its before/after previews, a refused FLUX edit and a plain generation.
// The PNGs come from `window.generateImageEditFixture.images` (path → base64), which
// scripts/verify-generate-image-edit-card.mjs writes from real files; the file service reads them.
import "../../packages/ui/src/styles.css";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
import { OrvletIntlProvider } from "../../packages/ui/src/i18n/IntlProvider.js";
import { TooltipProvider } from "../../packages/ui/src/components/ui/tooltip.js";
import { ToolCallBlock } from "../../packages/ui/src/ToolCallBlocks.js";
import type { TaskChatToolCallTreeNode } from "../../packages/ui/src/lib/toolCallTree.js";

declare global {
  interface Window {
    generateImageEditFixture: { workspace: string; images: Record<string, string> };
  }
}

const { workspace, images } = window.generateImageEditFixture;
const services = {
  fileService: {
    async readMediaPreview({ path }: { path: string }) {
      const dataBase64 = images[path];
      if (!dataBase64) throw new Error(`No fixture image for ${path}`);
      return { mediaType: "image/png", dataBase64 };
    },
  },
} as unknown as IServiceAccessor;

function call(id: string, input: Record<string, unknown>, output: string): TaskChatToolCallTreeNode {
  return {
    toolCall: { toolId: id, toolName: "GenerateImage", kind: "other", title: "GenerateImage", input, output, status: "completed", raw: {} },
    childToolCalls: [],
  } as unknown as TaskChatToolCallTreeNode;
}

const cards = [
  call(
    "edit",
    {
      prompt: "a shiny red apple on a wooden kitchen table, natural light",
      path: "art/table-apple.png",
      source_path: "art/table.png",
      mask_path: "art/table-mask.png",
      strength: 0.95,
    },
    "Saved a 512×512 PNG to art/table-apple.png (model segmind/tiny-sd, seed 11, 20 steps, 2.0 s). The user sees it in the transcript.",
  ),
  call(
    "flux",
    { prompt: "replace the middle", path: "art/flux.png", source_path: "art/table.png", mask_path: "art/table-mask.png" },
    "GenerateImage failed: 'black-forest-labs/FLUX.1-schnell' supports text-to-image generation only. Choose a Stable Diffusion 1.x/2.x image model to edit a source image.",
  ),
  call(
    "generate",
    { prompt: "a photo of an empty wooden kitchen table, natural light", path: "art/table.png" },
    "Saved a 512×512 PNG to art/table.png (model segmind/tiny-sd, seed 7, 20 steps, 1.9 s). The user sees it in the transcript.",
  ),
];

createRoot(document.getElementById("root")!).render(
  <OrvletIntlProvider>
    <TooltipProvider>
      <ServiceProvider services={services}>
        <main className="mx-auto max-w-3xl space-y-6 p-6" data-fixture="generate-image-edit-card">
          {cards.map((node) => (
            <section key={node.toolCall.toolId} data-fixture-card={node.toolCall.toolId}>
              <ToolCallBlock toolCallNode={node} workspacePath={workspace} />
            </section>
          ))}
        </main>
      </ServiceProvider>
    </TooltipProvider>
  </OrvletIntlProvider>,
);
