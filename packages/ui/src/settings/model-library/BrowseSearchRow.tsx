/**
 * One Browse search result (specs/model-library-multi-hub.md, row 2454): its source, size estimate and
 * fit, the setting that would let it load here, and Details.
 */
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { ModelMark } from "@/components/ui/ModelMark.js";
import {
  formatModelDisplayName,
  formatModelNamespace,
  type OrvletEngineSearchResult,
} from "@orvlet/shared";
import { StatusDot } from "@/settings/StatusDot.js";
import { ModelEstimateRow } from "./ModelEstimateRow.js";
import { hf2000QualificationForRepository } from "./hf2000Qualification.js";
import {
  type EstimateContext,
  formatBytes,
  formatCount,
  formatTokens,
  licenseLabel,
  licenseTone,
  searchFitInput,
} from "./modelLibraryShared.js";
import { unlockSetting } from "./modelUnlockRow2454.js";

export function BrowseSearchRow({
  result,
  onThisMac,
  downloading,
  memoryTotalBytes,
  estimateContext,
  onUnlockContext,
  onOpen,
}: {
  result: OrvletEngineSearchResult;
  onThisMac: boolean;
  downloading: boolean;
  memoryTotalBytes: number | undefined;
  estimateContext: EstimateContext;
  onUnlockContext: (context: number) => void;
  onOpen: () => void;
}) {
  const unlock = unlockSetting(result, memoryTotalBytes, estimateContext);
  const displayName = formatModelDisplayName(result.id);
  const publisher = formatModelNamespace(result.id);
  const qualification =
    (result.source ?? "huggingface") === "huggingface"
      ? hf2000QualificationForRepository(result.id)
      : undefined;

  return (
    <div
      className="border-t border-border/75 px-4 py-3.5 transition-colors first:border-t-0 hover:bg-hover/65"
      data-testid="model-library-result"
      data-repository={result.id}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2" title={result.id}>
            <ModelMark label={result.id} className="size-4 shrink-0" />
            <button
              type="button"
              onClick={onOpen}
              className="min-w-0 truncate text-left text-ui-base font-semibold text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {displayName}
            </button>
            {publisher ? (
              <span className="shrink-0 truncate text-ui-xs text-foreground-subtle">
                by {publisher}
              </span>
            ) : null}
            {onThisMac ? <Badge variant="default">On this Mac</Badge> : null}
            {downloading ? <Badge variant="secondary">In Downloads</Badge> : null}
            {result.gated !== "false" ? <Badge variant="secondary">Gated</Badge> : null}
            {qualification ? (
              <Badge
                variant={qualification.state === "not-verified" ? "secondary" : "outline"}
                title={qualification.reason}
                data-testid="model-library-qualification"
              >
                HF2000 rank {qualification.rank}: {qualification.stateLabel}
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs text-foreground-subtle">
            <span className="font-medium text-foreground/80">
              {result.source === "modelscope" ? "ModelScope" : "Hugging Face"}
            </span>
            <span aria-hidden="true">·</span>
            <span>{result.format === "gguf" ? "GGUF" : "MLX"}</span>
            {result.quantization ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{result.quantization}</span>
              </>
            ) : null}
            {result.weightBytes ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{formatBytes(result.weightBytes)}</span>
              </>
            ) : null}
            {result.contextTokens ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{formatTokens(result.contextTokens)} context</span>
              </>
            ) : null}
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{formatCount(result.downloads)} downloads</span>
            {result.likes > 0 ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{formatCount(result.likes)} likes</span>
              </>
            ) : null}
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1" title={result.license.summary}>
              <StatusDot tone={licenseTone(result.license)} />
              {licenseLabel(result.license)}
            </span>
          </div>
          {memoryTotalBytes !== undefined ? (
            <ModelEstimateRow fit={searchFitInput(result, memoryTotalBytes, estimateContext)} />
          ) : null}
          {unlock ? (
            <p className="flex flex-wrap items-center gap-2 text-ui-xs text-foreground-subtle" data-testid="model-library-unlock">
              <span>{unlock.label}</span>
              {unlock.context !== undefined ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="model-library-unlock-apply"
                  onClick={() => onUnlockContext(unlock.context!)}
                >
                  Apply
                </Button>
              ) : null}
            </p>
          ) : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant={onThisMac ? "outline" : "default"}
          data-testid="model-library-details"
          onClick={onOpen}
        >
          {onThisMac ? "Details" : "Inspect & get"}
        </Button>
      </div>
    </div>
  );
}
