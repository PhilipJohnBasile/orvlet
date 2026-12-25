// Run with: pnpm --dir packages/ui exec tsx --test test/libraryPaperChips.row1613.test.tsx
// Row 1613 (specs/model-lab-research-library.md, "Links"): the Library tab's model rows read Main's
// reverse link index through the Train service's state request and show only their own model links.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest, TrainingResult } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { LinkedPapersLine, useResearchPaperLinks } from "../src/settings/model-library/researchPaperLinks.js";

function Rows({ ids }: { ids: string[] }) {
  const links = useResearchPaperLinks(ids);
  return (
    <div>
      {ids.map((id) => (
        <div key={id} data-row={id}>
          <LinkedPapersLine links={links} targetKind="model" targetId={id} />
        </div>
      ))}
    </div>
  );
}

test("Library model rows show the papers linked to that model only, from one state request", async () => {
  const requests: TrainingRequest[] = [];
  const platform = {
    trainAndExport: async (request: TrainingRequest): Promise<TrainingResult> => {
      requests.push(request);
      return {
        ok: true,
        state: {
          researchLinks: [
            { paperId: "p1", title: "Attention Is All You Need", targetKind: "model", targetId: "mlx-community/Qwen3-0.6B-4bit" },
            { paperId: "p2", title: "LoRA", targetKind: "adapter", targetId: "mlx-community/Qwen3-0.6B-4bit" },
            { paperId: "p3", title: "Other", targetKind: "model", targetId: "other/model" },
          ],
        },
      } as unknown as TrainingResult;
    },
  } as unknown as IPlatformService;
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <PlatformProvider platform={platform}>
        <Rows ids={["mlx-community/Qwen3-0.6B-4bit", "no/links"]} />
      </PlatformProvider>,
    );
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.deepEqual(requests.map((request) => request.op), ["state"]);
  const first = container.querySelector('[data-row="mlx-community/Qwen3-0.6B-4bit"]');
  assert.match(first?.textContent ?? "", /Papers:Attention Is All You Need$/u);
  assert.equal(container.querySelector('[data-row="no/links"] [data-testid="linked-papers"]'), null);
  await act(async () => root.unmount());
});
