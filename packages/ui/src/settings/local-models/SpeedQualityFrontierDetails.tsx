// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2926 (specs/speed-quality-frontier-row-2926.md): status badges, selected point readout, and
// collapsible unmeasured-engine / data-table disclosures for SpeedQualityFrontier.
import { useState } from "react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleDashedIcon,
  ClockIcon,
} from "lucide-react";
import {
  engineDisplayName,
  isOrvletVariant,
  isScoredFrontierPoint,
  type FrontierFamily,
  type FrontierStandingStatus,
} from "@orvlet/shared/speed-quality-frontier";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.js";

export function FrontierStatusBadge({ status }: { status: FrontierStandingStatus }) {
  if (status === "on-frontier") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md bg-success/10 px-2 py-0.5 text-ui-xs font-medium text-success">
        <CheckCircle2Icon className="size-3.5" aria-hidden="true" />
        On frontier
      </span>
    );
  }
  if (status === "trailing") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md bg-warning/15 px-2 py-0.5 text-ui-xs font-medium text-warning">
        <AlertTriangleIcon className="size-3.5" aria-hidden="true" />
        Gap listed
      </span>
    );
  }
  if (status === "partial") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md bg-surface px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle">
        <ClockIcon className="size-3.5" aria-hidden="true" />
        Partial
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md bg-surface px-2 py-0.5 text-ui-xs font-medium text-foreground-subtlest">
      <CircleDashedIcon className="size-3.5" aria-hidden="true" />
      Unmeasured
    </span>
  );
}

export function SelectedPointReadout({ family, engine }: { family: FrontierFamily; engine: string | null }) {
  const point = family.points.find((item) => item.engine === engine) ?? family.points[0] ?? null;
  if (!point) {
    return (
      <p className="rounded-lg border border-border bg-card px-3 py-2 text-ui-sm text-foreground-subtle">
        No measured engine points are recorded for this family yet.
      </p>
    );
  }
  const scored = isScoredFrontierPoint(point);
  return (
    <div
      className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2 rounded-lg border border-border bg-card px-3 py-2.5"
      aria-live="polite"
      data-testid="speed-quality-readout"
    >
      <div className="min-w-0">
        <p className="text-ui-base font-medium text-foreground">
          {engineDisplayName(point.engine)}
          <span className="ms-2 text-ui-xs font-normal text-foreground-subtle">
            {isOrvletVariant(point.engine) ? "Orvlet Engine" : "Competing engine"}
          </span>
        </p>
        {point.parityNote ? <p className="mt-0.5 text-ui-sm text-foreground-subtle">{point.parityNote}</p> : null}
      </div>
      <dl className="flex flex-wrap items-center gap-x-5 gap-y-1 text-ui-sm">
        <div>
          <dt className="text-ui-xs text-foreground-subtlest">Decode</dt>
          <dd className="font-mono text-ui-base font-medium text-foreground">{point.decodeTps.toFixed(1)} tok/s</dd>
        </div>
        <div>
          <dt className="text-ui-xs text-foreground-subtlest">Prefill</dt>
          <dd className="font-mono text-ui-base text-foreground">
            {point.prefillTps !== null ? `${point.prefillTps} tok/s` : "Not recorded"}
          </dd>
        </div>
        <div>
          <dt className="text-ui-xs text-foreground-subtlest">Quality</dt>
          <dd className="font-mono text-ui-base text-foreground">
            {scored
              ? `${Math.round(point.quality * 100)}%${point.qualityMetric ? ` (${point.qualityMetric})` : ""}`
              : "Unmeasured"}
          </dd>
        </div>
      </dl>
    </div>
  );
}

export function FamilyDisclosures({ family }: { family: FrontierFamily }) {
  const [unmeasuredOpen, setUnmeasuredOpen] = useState(false);
  const [tableOpen, setTableOpen] = useState(false);

  return (
    <div className="flex flex-col gap-2">
      {family.notMeasured.length > 0 ? (
        <Collapsible open={unmeasuredOpen} onOpenChange={setUnmeasuredOpen}>
          <CollapsibleTrigger className="flex w-full items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-left text-ui-sm font-medium text-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <span>Unmeasured engines ({family.notMeasured.length})</span>
            <ChevronDownIcon
              className={`size-4 text-foreground-subtle transition-transform ${unmeasuredOpen ? "rotate-180" : ""}`}
              aria-hidden="true"
            />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ul
              className="mt-1.5 space-y-1 rounded-lg border border-border bg-surface px-3 py-2 text-ui-sm text-foreground-subtle"
              data-testid="speed-quality-unmeasured-list"
            >
              {family.notMeasured.map((entry) => (
                <li key={entry.engine}>
                  <span className="font-medium text-foreground">{engineDisplayName(entry.engine)}</span>: {entry.reason}
                </li>
              ))}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      {family.points.length > 0 ? (
        <Collapsible open={tableOpen} onOpenChange={setTableOpen}>
          <CollapsibleTrigger className="flex w-full items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-left text-ui-sm font-medium text-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <span>Measured engine table ({family.points.length})</span>
            <ChevronDownIcon
              className={`size-4 text-foreground-subtle transition-transform ${tableOpen ? "rotate-180" : ""}`}
              aria-hidden="true"
            />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-1.5 overflow-x-auto rounded-lg border border-border bg-card">
              <table className="w-full border-collapse text-left text-ui-sm">
                <thead>
                  <tr className="border-b border-border text-ui-xs font-medium text-foreground-subtle">
                    <th className="px-3 py-2">Engine</th>
                    <th className="px-3 py-2">Decode</th>
                    <th className="px-3 py-2">Prefill</th>
                    <th className="px-3 py-2">Quality</th>
                    <th className="px-3 py-2">Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {family.points.map((point) => (
                    <tr key={point.engine} className="border-b border-border last:border-b-0">
                      <td className="px-3 py-2 font-medium text-foreground">{engineDisplayName(point.engine)}</td>
                      <td className="px-3 py-2 font-mono text-foreground">{point.decodeTps.toFixed(1)} tok/s</td>
                      <td className="px-3 py-2 font-mono text-foreground-subtle">
                        {point.prefillTps !== null ? `${point.prefillTps} tok/s` : "—"}
                      </td>
                      <td className="px-3 py-2 font-mono text-foreground-subtle">
                        {isScoredFrontierPoint(point) ? `${Math.round(point.quality * 100)}%` : "Unmeasured"}
                      </td>
                      <td className="px-3 py-2 text-foreground-subtle">{point.parityNote ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}
