/**
 * Linked research papers on Train rows (specs/model-lab-research-library.md): a read-only projection
 * of Main's reverse link index (`TrainingStateView.researchLinks`). The research library owns links;
 * these rows never edit them.
 */
import { useEffect, useState } from "react";
import { BookOpenIcon } from "lucide-react";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import type { ResearchPaperLinkIndexEntry } from "@orvlet/shared/train-and-export";

export function LinkedPapersLine({
  links,
  targetKind,
  targetId,
}: {
  links: readonly ResearchPaperLinkIndexEntry[] | undefined;
  targetKind: ResearchPaperLinkIndexEntry["targetKind"];
  targetId: string;
}) {
  const mine = (links ?? []).filter(
    (link) => link.targetKind === targetKind && link.targetId === targetId,
  );
  if (!mine.length) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-1.5 text-ui-xs text-foreground-subtle"
      data-testid="linked-papers"
    >
      <BookOpenIcon className="size-3.5" aria-hidden="true" />
      <span>Papers:</span>
      {mine.map((link) => (
        <span key={link.paperId} className="rounded border border-border px-1.5 py-0.5">
          {link.title ?? link.enteredSource}
        </span>
      ))}
    </div>
  );
}

/**
 * Main's reverse link index for the Library tab's model rows (`TrainingStateView.researchLinks`), read
 * once when the tab mounts and again when `refreshKey` changes. Without the desktop's Train service the
 * rows simply show no papers.
 */
export function useResearchPaperLinks(refreshKey?: unknown): readonly ResearchPaperLinkIndexEntry[] | undefined {
  const platform = usePlatform();
  const [links, setLinks] = useState<readonly ResearchPaperLinkIndexEntry[] | undefined>(undefined);
  useEffect(() => {
    if (!platform.trainAndExport) return;
    let cancelled = false;
    void platform
      .trainAndExport({ op: "state" })
      .then((result) => {
        if (!cancelled && result.state) setLinks(result.state.researchLinks);
      })
      .catch((error: unknown) => logger.warn("[Library] Reading linked papers failed", error));
    return () => {
      cancelled = true;
    };
  }, [platform, refreshKey]);
  return links;
}
