/**
 * Model library → Browse → Compatibility ranking (specs/model-library-multi-hub.md, "Compatibility
 * ranking"). Collapsed until the user opens it; ranks only the sources the user selects from state
 * this page already holds. It never searches, reads details, downloads, loads or deletes: a search
 * result's Details opens the existing source-preserving Details flow.
 */
import { useMemo, useState } from "react";
import type {
  OrvletEngineModel,
  OrvletEngineModelHubSource,
  OrvletEngineSearchResult,
  OrvletEngineSupervisorState,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { StatusDot, type StatusDotTone } from "@/settings/StatusDot.js";
import { formatLabel, licenseLabel, licenseTone, type EstimateContext } from "./modelLibraryShared.js";
import {
  COMPATIBILITY_CHECK_LABELS,
  COMPATIBILITY_CHECKS,
  COMPATIBILITY_FORMATS,
  COMPATIBILITY_TASKS,
  COMPATIBILITY_VERDICT_LABELS,
  describeHardwareEvidence,
  rankModelCompatibility,
  type CompatibilityFormat,
  type CompatibilityTask,
  type CompatibilityVerdict,
  type MachineHardwareFacts,
  type RankedCompatibilityEntry,
} from "./compatibilityRankingShared.js";

const INITIAL_VISIBLE = 8;

const VERDICT_TONE: Readonly<Record<CompatibilityVerdict, StatusDotTone>> = {
  compatible: "green",
  unknown: "subtle",
  incompatible: "red",
};

export function ModelCompatibilityRanking({
  models,
  results,
  hub,
  memoryTotalBytes,
  hardware,
  engine,
  estimateContext,
  browseTask,
  onOpenDetails,
}: {
  /** The Library listing already read from this Mac's local metadata. */
  models: readonly OrvletEngineModel[];
  /** The current explicit search's results; null until the user searches the selected hub. */
  results: readonly OrvletEngineSearchResult[] | null;
  /** The hub Browse searches now (labels the search-results source). */
  hub: OrvletEngineModelHubSource;
  memoryTotalBytes: number | undefined;
  hardware: MachineHardwareFacts | undefined;
  engine: OrvletEngineSupervisorState | undefined;
  estimateContext: EstimateContext;
  /**
   * Browse's Task filter when it names one task; the panel's Task follows it until the user picks
   * a Task in the panel (Text generation while Browse's filter is Any task).
   */
  browseTask: CompatibilityTask | undefined;
  /** Opens a search result's existing Details flow; the ranking itself has no other action. */
  onOpenDetails: (result: OrvletEngineSearchResult) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pickedTask, setPickedTask] = useState<CompatibilityTask | null>(null);
  const task = pickedTask ?? browseTask ?? "text-generation";
  const [format, setFormat] = useState<CompatibilityFormat>("any");
  const [includeLocal, setIncludeLocal] = useState(true);
  const [includeSearch, setIncludeSearch] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const hubName = hub === "modelscope" ? "ModelScope" : "Hugging Face";
  const searchAvailable = results !== null;

  // The engine state is polled and re-created every few seconds; only these three facts affect a rating
  // (specs/model-fit-stable.md), so the ranking is computed from them and does not re-assess on every poll.
  const engineProcess = engine?.process;
  const engineDetail = engine?.detail;
  const engineBudget = engine?.status?.memory.budgetBytes;
  const stableEngine = useMemo(
    () => (engineProcess === undefined ? undefined : ({ process: engineProcess, detail: engineDetail, status: engineBudget === undefined ? undefined : { memory: { budgetBytes: engineBudget } } } as unknown as typeof engine)),
    [engineProcess, engineDetail, engineBudget],
  );
  const ranked = useMemo(
    () =>
      open
        ? rankModelCompatibility(
            {
              ...(includeLocal ? { local: models } : {}),
              ...(includeSearch && results ? { search: results } : {}),
              library: models,
            },
            { task, format, context: estimateContext, totalMemoryBytes: memoryTotalBytes, hardware, engine: stableEngine },
          )
        : [],
    [open, includeLocal, includeSearch, models, results, task, format, estimateContext, memoryTotalBytes, hardware, stableEngine],
  );
  const shown = showAll ? ranked : ranked.slice(0, INITIAL_VISIBLE);
  const noSource = !includeLocal && !(includeSearch && searchAvailable);

  return (
    <section className="space-y-2" aria-labelledby="model-compatibility-heading" data-testid="model-compatibility-ranking">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 max-w-2xl">
          <h3 id="model-compatibility-heading" className="text-ui-sm font-medium text-foreground">
            Compatibility ranking
          </h3>
          <p className="text-ui-xs text-foreground-subtle">
            Ranks models on this Mac and your current search results by task, format, memory, hardware and runtime
            evidence. It uses only what this page already shows: no recommendation feed, search, download or load.
            Missing evidence is shown as unknown.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-expanded={open}
          aria-controls={open ? "model-compatibility-panel" : undefined}
          data-testid="model-compatibility-toggle"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? "Hide ranking" : "Rank compatibility"}
        </Button>
      </div>
      {open ? (
        <div id="model-compatibility-panel" className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Select value={task} onValueChange={(value) => setPickedTask(value as CompatibilityTask)}>
              <SelectTrigger aria-label="Ranking task" className="w-40" data-testid="model-compatibility-task">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {COMPATIBILITY_TASKS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={format} onValueChange={(value) => setFormat(value as CompatibilityFormat)}>
              <SelectTrigger aria-label="Ranking format" className="w-32" data-testid="model-compatibility-format">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {COMPATIBILITY_FORMATS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className="flex items-center gap-2 text-ui-sm text-foreground">
              <Checkbox
                checked={includeLocal}
                onCheckedChange={(checked) => setIncludeLocal(checked === true)}
                data-testid="model-compatibility-source-local"
              />
              Models on this Mac ({models.length})
            </label>
            <label className="flex items-center gap-2 text-ui-sm text-foreground">
              <Checkbox
                checked={includeSearch && searchAvailable}
                disabled={!searchAvailable}
                onCheckedChange={(checked) => setIncludeSearch(checked === true)}
                data-testid="model-compatibility-source-search"
              />
              {results ? `${hubName} search results (${results.length})` : `${hubName} search results (search first)`}
            </label>
          </div>
          <p className="text-ui-xs text-foreground-subtle" data-testid="model-compatibility-hardware">
            {describeHardwareEvidence(hardware, memoryTotalBytes, engine)} Memory uses the selected Estimate at context.
          </p>
          {noSource ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="model-compatibility-no-source">
              Choose models on this Mac or search a source to rank.
            </p>
          ) : ranked.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="model-compatibility-empty">
              The selected sources have no models to rank.
            </p>
          ) : (
            <>
              <SettingsGroupCard>
                <ol aria-label="Models ranked by compatibility">
                  {shown.map((entry, index) => (
                    <CompatibilityRow key={entry.key} entry={entry} rank={index + 1} onOpenDetails={onOpenDetails} />
                  ))}
                </ol>
              </SettingsGroupCard>
              {ranked.length > INITIAL_VISIBLE ? (
                <Button type="button" size="sm" variant="ghost" onClick={() => setShowAll((value) => !value)}>
                  {showAll ? "Show fewer" : `Show all ${ranked.length}`}
                </Button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

function CompatibilityRow({
  entry,
  rank,
  onOpenDetails,
}: {
  entry: RankedCompatibilityEntry;
  rank: number;
  onOpenDetails: (result: OrvletEngineSearchResult) => void;
}) {
  return (
    <li
      className="border-t border-border px-4 py-3 first:border-t-0"
      data-testid="model-compatibility-entry"
      data-entry-id={entry.id}
      data-origin={entry.origin}
      data-verdict={entry.verdict}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="text-ui-xs text-foreground-subtle">{rank}.</span>
            <span className="truncate font-mono text-ui-sm text-foreground" title={entry.id}>
              {entry.id}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" data-testid="model-compatibility-verdict">
              <StatusDot tone={VERDICT_TONE[entry.verdict]} />
              {COMPATIBILITY_VERDICT_LABELS[entry.verdict]} · {entry.passed} of {COMPATIBILITY_CHECKS.length} checks
            </Badge>
            <Badge variant="outline" data-testid="model-compatibility-source">
              {entry.sourceLabel}
            </Badge>
            <Badge variant="outline">{formatLabel(entry.format)}</Badge>
            <Badge variant="outline" title={entry.license?.summary}>
              <StatusDot tone={licenseTone(entry.license)} />
              {licenseLabel(entry.license)}
            </Badge>
            {entry.origin === "search" && entry.onThisMac ? <Badge variant="default">On this Mac</Badge> : null}
          </div>
          <ul className="space-y-0.5 text-ui-xs" aria-label={`Compatibility evidence for ${entry.id}`}>
            {entry.checks.map((item) => (
              <li key={item.id} data-check={item.id} data-verdict={item.verdict}>
                <span className="font-medium text-foreground">
                  {COMPATIBILITY_CHECK_LABELS[item.id]}: {COMPATIBILITY_VERDICT_LABELS[item.verdict]}.
                </span>{" "}
                <span className="text-foreground-subtle">{item.reason}</span>
              </li>
            ))}
          </ul>
        </div>
        {entry.origin === "search" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={`Open details for ${entry.id} from ${entry.sourceLabel}`}
            data-testid="model-compatibility-details"
            onClick={() => onOpenDetails(entry.result)}
          >
            Details
          </Button>
        ) : null}
      </div>
    </li>
  );
}
