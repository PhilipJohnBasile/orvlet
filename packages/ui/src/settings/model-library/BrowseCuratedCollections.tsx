/**
 * Curated local collections shown below Hugging Face / ModelScope search in Model library → Browse.
 * Organised into three concise shelves so they never bury the primary search bar.
 */
import { useState } from "react";
import { RECOGNISED_LARGE_MODELS, type OrvletEngineDownload, type OrvletEngineModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import type { MachineHardwareFacts } from "./compatibilityRankingShared.js";
import { DocumentParsersCard } from "./DocumentParsersCard.js";
import { FlintLibraryEntry } from "./FlintLibraryEntry.js";
import { LargeModelLibraryEntry } from "./LargeModelLibraryEntry.js";
import { ModelTrioCard } from "./ModelTrioCard.js";
import { VeryLargeModelEntries } from "./VeryLargeModelEntry.js";
import { VisionDetectionCard } from "./VisionDetectionCard.js";
import { WispLibraryEntry } from "./WispLibraryEntry.js";
import { WatchModelEntries } from "./WatchModelEntries.js";

type CuratedShelf = "starter" | "parsers" | "specialists";

const SHELVES: ReadonlyArray<{ id: CuratedShelf; label: string }> = [
  { id: "starter", label: "Starter Trio" },
  { id: "parsers", label: "Document, Vision & Speech" },
  { id: "specialists", label: "Frontier & Watchlist" },
];

export function BrowseCuratedCollections({
  models,
  downloads,
  memoryTotalBytes,
  freeDiskBytes,
  hardware,
  onDownloadStarted,
}: {
  models: readonly OrvletEngineModel[];
  downloads: readonly OrvletEngineDownload[];
  memoryTotalBytes: number | undefined;
  freeDiskBytes?: number;
  hardware?: MachineHardwareFacts;
  onDownloadStarted: () => void;
}) {
  const [shelf, setShelf] = useState<CuratedShelf>("starter");

  return (
    <section className="space-y-3 pt-2" data-testid="model-library-curated-collections">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui-lg font-medium text-foreground">Curated for this Mac</h3>
        <div className="flex flex-wrap items-center gap-1">
          {SHELVES.map((item) => (
            <Button
              key={item.id}
              type="button"
              size="sm"
              variant={shelf === item.id ? "selected" : "ghost"}
              className="h-7 rounded-lg px-2.5 text-ui-xs"
              data-testid={`model-library-curated-${item.id}`}
              onClick={() => setShelf(item.id)}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </div>
      {shelf === "starter" ? (
        <div className="space-y-3">
          <ModelTrioCard
            models={models}
            downloads={downloads}
            memoryTotalBytes={memoryTotalBytes}
            onDownloadStarted={onDownloadStarted}
          />
          <FlintLibraryEntry
            models={models}
            downloads={downloads}
            memoryTotalBytes={memoryTotalBytes}
            hardware={hardware}
            onDownloadStarted={onDownloadStarted}
          />
          <WispLibraryEntry
            models={models}
            downloads={downloads}
            memoryTotalBytes={memoryTotalBytes}
            hardware={hardware}
            onDownloadStarted={onDownloadStarted}
          />
        </div>
      ) : shelf === "parsers" ? (
        <div className="space-y-3">
          <VisionDetectionCard />
          <DocumentParsersCard
            models={models}
            downloads={downloads}
            memoryTotalBytes={memoryTotalBytes}
            onDownloadStarted={onDownloadStarted}
          />
          <DocumentParsersCard
            variant="speech"
            models={models}
            downloads={downloads}
            memoryTotalBytes={memoryTotalBytes}
            onDownloadStarted={onDownloadStarted}
          />
        </div>
      ) : (
        <div className="space-y-3">
          {RECOGNISED_LARGE_MODELS.map((entry) => (
            <LargeModelLibraryEntry
              key={entry.id}
              entry={entry}
              memoryTotalBytes={memoryTotalBytes}
              freeDiskBytes={freeDiskBytes}
            />
          ))}
          <VeryLargeModelEntries memoryTotalBytes={memoryTotalBytes} freeDiskBytes={freeDiskBytes} />
          <WatchModelEntries models={models} memoryTotalBytes={memoryTotalBytes} freeDiskBytes={freeDiskBytes} />
        </div>
      )}
    </section>
  );
}
