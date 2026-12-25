// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2926 (specs/speed-quality-frontier-row-2926.md): interactive speed-vs-quality frontier
// workbench for Settings -> Local models -> Orvlet Engine. Reads only the static same-Mac
// snapshot; never starts the engine or fetches over the network.
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ClockIcon,
  TrendingUpIcon,
} from "lucide-react";
import {
  speedQualityFrontier,
  summarizeFrontierSnapshot,
  type FrontierFamily,
  type FrontierSnapshot,
} from "@orvlet/shared/speed-quality-frontier";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { SpeedQualityFrontierChart } from "./SpeedQualityFrontierChart.js";
import {
  FamilyDisclosures,
  FrontierStatusBadge,
  SelectedPointReadout,
} from "./SpeedQualityFrontierDetails.js";

function FamilyDetailPanel({
  family,
  selectedEngine,
  onSelectEngine,
}: {
  family: FrontierFamily;
  selectedEngine: string | null;
  onSelectEngine: (engine: string) => void;
}) {
  return (
    <div
      role="tabpanel"
      id={`frontier-panel-${family.family}`}
      aria-labelledby={`frontier-tab-${family.family}`}
      className="space-y-3"
      data-testid="speed-quality-family"
      data-family={family.family}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h4 className="text-ui-base font-medium text-foreground">{family.displayName}</h4>
          <p className="text-ui-sm text-foreground-subtle">
            <span className="font-mono">{family.checkpoint}</span>
            {family.measuredAt ? ` · Measured ${family.measuredAt.slice(0, 10)} on ${family.machine}` : ""}
          </p>
        </div>
        <FrontierStatusBadge status={family.status} />
      </div>

      {family.qualityMeasuredCount === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">
          Speed measured · Quality not scored for this checkpoint yet.
        </p>
      ) : null}

      <SpeedQualityFrontierChart
        family={family}
        selectedEngine={selectedEngine}
        onSelectEngine={onSelectEngine}
      />

      <SelectedPointReadout family={family} engine={selectedEngine} />

      {!family.onOrBeyond ? (
        <div
          className="space-y-1.5 rounded-lg border border-border bg-surface px-3 py-2.5"
          data-testid="speed-quality-gap-card"
        >
          <p className="text-ui-sm font-medium text-foreground">
            {family.gap
              ? family.gap.summary
              : family.qualityMeasuredCount === 0
                ? "Same-Mac speed measured, but the 20-item quality suite has not been scored across engines yet."
                : "Orvlet quality and speed are measured, but competing engines have not been scored on this checkpoint yet."}
          </p>
          {family.plan ? <p className="text-ui-sm text-foreground-subtle">Plan: {family.plan}</p> : null}
          {family.rerunCommand ? (
            <p className="truncate font-mono text-ui-xs text-foreground-subtlest" title={family.rerunCommand}>
              {family.rerunCommand}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="text-ui-sm text-foreground-subtle">
          Orvlet is on or beyond the best measured competitor speed-quality frontier for this family.
        </p>
      )}

      <FamilyDisclosures family={family} />
    </div>
  );
}

/**
 * Row 2926 (specs/speed-quality-frontier-row-2926.md): same-Mac speed-quality frontier chart,
 * family switcher, and honest per-family gap/plan tracker.
 */
export function SpeedQualityFrontier({ snapshot = speedQualityFrontier }: { snapshot?: FrontierSnapshot }) {
  const [activeFamilyId, setActiveFamilyId] = useState<string>(() => snapshot.families[0]?.family ?? "");
  const [selectedEngines, setSelectedEngines] = useState<Record<string, string>>({});
  const [gapsOpen, setGapsOpen] = useState(false);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const summary = useMemo(() => summarizeFrontierSnapshot(snapshot), [snapshot]);
  const activeFamily =
    snapshot.families.find((family) => family.family === activeFamilyId) ?? snapshot.families[0] ?? null;
  const gapFamilies = useMemo(
    () => snapshot.families.filter((family) => !family.onOrBeyond),
    [snapshot.families],
  );

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = snapshot.families.length;
    if (count === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % count;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + count) % count;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = count - 1;
    if (nextIndex !== null) {
      event.preventDefault();
      const target = snapshot.families[nextIndex]!;
      setActiveFamilyId(target.family);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <SettingsGroupCard>
      <section
        className="space-y-4 px-4 py-3.5"
        aria-labelledby="speed-quality-frontier-title"
        data-testid="speed-quality-frontier"
      >
        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="speed-quality-frontier-title" className="flex items-center gap-2 text-ui-base font-medium text-foreground">
              <TrendingUpIcon className="size-4 text-foreground-subtle" aria-hidden="true" />
              Speed and quality against other engines
            </h3>
            <span className="font-mono text-ui-xs text-foreground-subtlest">
              {snapshot.machine}
              {snapshot.generatedAt ? ` · ${snapshot.generatedAt.slice(0, 10)}` : ""}
            </span>
          </div>
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Recorded benchmarks on {snapshot.machine}
            {snapshot.generatedAt ? ` (${snapshot.generatedAt.slice(0, 10)})` : ""} from committed
            receipts. Unmeasured engines and unscored quality axes are kept explicit rather than
            estimated.
          </p>
        </div>

        {snapshot.families.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="speed-quality-frontier-empty">
            No frontier run is recorded yet. Run scripts/frontier-bench-row2926.mjs, then
            scripts/build-speed-quality-frontier.mjs.
          </p>
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="speed-quality-summary">
              <div className="rounded-lg border border-border bg-card px-3 py-2">
                <dt className="text-ui-sm text-foreground-subtle">On frontier</dt>
                <dd className="font-mono text-ui-base font-medium text-foreground">
                  {summary.onFrontierCount} / {summary.totalFamilies}
                </dd>
              </div>
              <div className="rounded-lg border border-border bg-card px-3 py-2">
                <dt className="text-ui-sm text-foreground-subtle">Trailing</dt>
                <dd className="font-mono text-ui-base font-medium text-foreground">{summary.trailingCount}</dd>
              </div>
              <div className="rounded-lg border border-border bg-card px-3 py-2">
                <dt className="text-ui-sm text-foreground-subtle">Partial</dt>
                <dd className="font-mono text-ui-base font-medium text-foreground">{summary.partialCount}</dd>
              </div>
              <div className="rounded-lg border border-border bg-card px-3 py-2">
                <dt className="text-ui-sm text-foreground-subtle">Measured points</dt>
                <dd className="font-mono text-ui-base font-medium text-foreground">
                  {summary.measuredPointsCount} ({summary.scoredQualityPointsCount} scored)
                </dd>
              </div>
            </dl>

            <div className="space-y-1.5">
            <div
              role="tablist"
              aria-label="Model families"
              className="flex flex-wrap gap-1.5"
              data-testid="speed-quality-family-tabs"
            >
              {snapshot.families.map((family, index) => {
                const active = activeFamily?.family === family.family;
                const statusLabel =
                  family.status === "on-frontier"
                    ? "On frontier"
                    : family.status === "trailing"
                      ? "Trailing"
                      : "Partial";
                return (
                  <button
                    key={family.family}
                    ref={(node) => {
                      tabRefs.current[index] = node;
                    }}
                    type="button"
                    role="tab"
                    id={`frontier-tab-${family.family}`}
                    aria-selected={active}
                    aria-controls={`frontier-panel-${family.family}`}
                    tabIndex={active ? 0 : -1}
                    title={`${family.displayName} — ${statusLabel}`}
                    data-testid={`frontier-tab-${family.family}`}
                    onClick={() => setActiveFamilyId(family.family)}
                    onKeyDown={(event) => handleTabKeyDown(event, index)}
                    className={`inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-ui-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring ${
                      active
                        ? "border-border-hover bg-selected font-semibold text-foreground dark:bg-card-selected"
                        : "border-transparent bg-transparent text-foreground-subtle hover:bg-hover hover:text-foreground"
                    }`}
                  >
                    <span>{family.displayName}</span>
                    <span className="sr-only">{` (${statusLabel})`}</span>
                    {family.status === "on-frontier" ? (
                      <CheckCircle2Icon className="size-3 text-success" aria-hidden="true" />
                    ) : family.status === "trailing" ? (
                      <AlertTriangleIcon className="size-3 text-warning" aria-hidden="true" />
                    ) : (
                      <ClockIcon className="size-3 text-foreground-subtlest" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-sm text-foreground-subtle">
              <span className="inline-flex items-center gap-1">
                <CheckCircle2Icon className="size-3 text-success" aria-hidden="true" />
                On frontier
              </span>
              <span className="inline-flex items-center gap-1">
                <AlertTriangleIcon className="size-3 text-warning" aria-hidden="true" />
                Trailing
              </span>
              <span className="inline-flex items-center gap-1">
                <ClockIcon className="size-3 text-foreground-subtlest" aria-hidden="true" />
                Partial
              </span>
            </p>
            </div>

            {activeFamily ? (
              <FamilyDetailPanel
                key={activeFamily.family}
                family={activeFamily}
                selectedEngine={selectedEngines[activeFamily.family] ?? activeFamily.points[0]?.engine ?? null}
                onSelectEngine={(engine) =>
                  setSelectedEngines((current) => ({ ...current, [activeFamily.family]: engine }))
                }
              />
            ) : null}

            {gapFamilies.length > 0 ? (
              <Collapsible open={gapsOpen} onOpenChange={setGapsOpen}>
                <CollapsibleTrigger
                  className="flex w-full items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-left text-ui-sm font-medium text-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                  data-testid="speed-quality-gap-tracker-toggle"
                >
                  <span>Per-family gaps and plans ({gapFamilies.length})</span>
                  <ChevronDownIcon
                    className={`size-4 text-foreground-subtle transition-transform ${gapsOpen ? "rotate-180" : ""}`}
                    aria-hidden="true"
                  />
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <ul
                    className="mt-1.5 divide-y divide-border rounded-lg border border-border bg-surface"
                    data-testid="speed-quality-gap-tracker"
                  >
                    {gapFamilies.map((family) => (
                      <li key={family.family} className="space-y-1 px-3 py-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => setActiveFamilyId(family.family)}
                            className="text-left text-ui-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                          >
                            {family.displayName}
                          </button>
                          <FrontierStatusBadge status={family.status} />
                        </div>
                        {family.gap ? <p className="text-ui-sm text-foreground">{family.gap.summary}</p> : null}
                        {family.plan ? <p className="text-ui-sm text-foreground-subtle">{family.plan}</p> : null}
                      </li>
                    ))}
                  </ul>
                </CollapsibleContent>
              </Collapsible>
            ) : null}
          </>
        )}
      </section>
    </SettingsGroupCard>
  );
}
