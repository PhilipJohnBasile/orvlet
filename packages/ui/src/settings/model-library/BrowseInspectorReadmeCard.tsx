// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * README / Highlights card inside the right-pane Model Explore Inspector.
 * Renders live formatted Hugging Face or ModelScope README.md markdown, with a Raw toggle.
 */
import { useState } from "react";
import { Loader2Icon, RefreshCwIcon } from "lucide-react";
import type { OrvletEngineModelDetails, OrvletEngineModelHubSource } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { ModelCardMarkdown } from "./ModelCardMarkdown.js";
import type { CuratedExploreEntry } from "./curatedExploreEntries.js";

export function BrowseInspectorReadmeCard({
  hubLabel,
  details,
  loadingDetails,
  curated,
  hasSearchResult,
  onRequestLiveDetails,
  onInspectCuratedOnHub,
  onOpenLink,
}: {
  hubLabel: string;
  details: OrvletEngineModelDetails | null;
  loadingDetails: boolean;
  curated: CuratedExploreEntry | null;
  hasSearchResult: boolean;
  onRequestLiveDetails: () => void;
  onInspectCuratedOnHub: (id: string, source: OrvletEngineModelHubSource, format: "mlx" | "gguf") => void;
  onOpenLink: (url: string) => void;
}) {
  const [rawReadme, setRawReadme] = useState(false);

  return (
    <section className="space-y-2.5 border-t border-border pt-4" aria-label="Model README">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-ui-base font-medium text-foreground">
          Model card
        </h4>
        {details?.card ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="text-ui-sm"
            onClick={() => setRawReadme((current) => !current)}
          >
            {rawReadme ? "Formatted" : "Raw markdown"}
          </Button>
        ) : null}
      </div>

      <div className="max-h-[28rem] overflow-y-auto">
        {loadingDetails ? (
          <div className="flex items-center gap-2 py-4 text-ui-sm text-foreground-subtle">
            <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            Fetching live README.md and file metadata from {hubLabel}…
          </div>
        ) : details?.card ? (
          rawReadme ? (
            <pre className="whitespace-pre-wrap rounded-lg bg-surface p-3 font-mono text-ui-sm leading-relaxed text-foreground/90">
              {details.card}
              {details.cardTruncated ? "\n…" : ""}
            </pre>
          ) : (
            <ModelCardMarkdown
              markdown={details.card}
              truncated={details.cardTruncated}
              onOpenLink={onOpenLink}
            />
          )
        ) : curated && !hasSearchResult ? (
          <div className="space-y-3">
            <h5 className="text-ui-sm font-medium text-foreground">{curated.displayName}</h5>
            <p className="text-ui-sm leading-relaxed text-foreground/85">{curated.summary}</p>
            <div className="space-y-1.5">
              <p className="text-ui-sm font-medium text-foreground-subtle">
                Highlights
              </p>
              <ul className="list-disc space-y-1.5 pl-5 text-ui-sm text-foreground/85">
                {curated.highlights.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
            <div className="pt-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onInspectCuratedOnHub(curated.id, curated.source, curated.format)}
              >
                <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                Load live README &amp; variants from {hubLabel}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            <p className="text-ui-sm text-foreground-subtle">
              Live model card has not been fetched yet. Click below to read the full{" "}
              <code className="font-mono text-ui-xs">README.md</code>, pinned commit checksums, and quantization variants from {hubLabel}.
            </p>
            <Button type="button" size="sm" variant="outline" onClick={onRequestLiveDetails}>
              <RefreshCwIcon className="size-3.5" aria-hidden="true" />
              Load live README from {hubLabel}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
