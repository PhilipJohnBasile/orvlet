// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// PDF page-region comments for element feedback (specs/pdf-region-comments.md): the PDF viewer with a
// drag-to-draw overlay; a drawn rectangle becomes a comment target, and each region comment of this
// file is outlined on its page and listed so it can be shown even when its page is not on screen.
import { Suspense, lazy, useMemo, useState } from "react";
import { buildPdfRegionTarget, type ElementSnapshot, type ElementTarget, type PdfRegion } from "@orvlet/shared";
import { base64ToBytes } from "@/components/MediaCredentialsBar.js";
import { Button } from "@/components/ui/button.js";
import type { ElementComment } from "@/lib/elementFeedback.js";

const PdfViewer = lazy(() => import("@/components/ui/pdf-viewer.js").then((module) => ({ default: module.PdfViewer })));

export function PdfElements({
  snapshot,
  comments,
  onChoose,
}: {
  snapshot: ElementSnapshot;
  comments: readonly ElementComment[];
  onChoose: (build: () => ElementTarget) => void;
}) {
  const base64 = snapshot.pdf?.previewBase64;
  const source = useMemo(() => (base64 ? base64ToBytes(base64) : null), [base64]);
  const [requestedPage, setRequestedPage] = useState<number | null>(null);
  const regions = comments.flatMap((comment) => {
    const target = comment.anchor.target;
    return target.type === "pdfRegion" ? [{ id: comment.id, page: target.page, x: target.x, y: target.y, w: target.w, h: target.h }] : [];
  });
  if (!source) return <p className="text-ui-sm text-foreground-subtle">This PDF is larger than 8 MiB, so it cannot be shown for comments here.</p>;
  const draw = (region: PdfRegion) => onChoose(() => buildPdfRegionTarget(snapshot, region));
  return (
    <section className="space-y-2" aria-label="PDF" data-testid="pdf-elements">
      <p className="text-ui-sm text-foreground-subtle">Drag on a page to comment on that region.</p>
      <div className="h-[520px] overflow-hidden rounded-lg border border-border">
        <Suspense fallback={<div className="p-3 text-ui-base text-foreground-subtle">Loading PDF…</div>}>
          <PdfViewer source={source} className="h-full" regions={regions} onRegionDrawn={draw} requestedPage={requestedPage} />
        </Suspense>
      </div>
      {regions.length > 0 ? (
        <ul className="flex flex-wrap gap-1" aria-label="Commented regions">
          {regions.map((region, index) => (
            <li key={region.id}>
              <Button type="button" size="sm" variant="outline" data-testid="pdf-region-jump" onClick={() => setRequestedPage(region.page)}>
                {`Page ${region.page} · region ${index + 1}`}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
