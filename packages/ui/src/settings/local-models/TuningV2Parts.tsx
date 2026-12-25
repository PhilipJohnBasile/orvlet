// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import type { OrvletEngineTuningProfile, OrvletEngineTuningProgress } from "@orvlet/shared/orvlet-engine-tuning";
import { changedSettings, explainSettings, stagePosition } from "./tuningV2Model.js";
import { TuningParetoFrontierChart } from "./tuning-charts/TuningParetoFrontierChart.js";

/** Live staged progress: stage name and count, elapsed against the time budget, and the setting being measured. */
export function TuningStageProgress(props: { progress: OrvletEngineTuningProgress }) {
  const { progress } = props;
  const position = stagePosition(progress);
  const stage = progress.stage ? `${progress.stage}${position ? ` (stage ${position.index} of ${position.total})` : ""}` : null;
  const time = progress.budgetSeconds ? ` · ${Math.round(progress.elapsedSeconds ?? 0)} s of ${Math.round(progress.budgetSeconds)} s` : "";
  return (
    <div className="space-y-1" data-testid="orvlet-engine-tuning-progress">
      <p className="text-ui-sm text-foreground-subtle">
        {`${stage ? `${stage} · ` : ""}Trying setting ${Math.min(progress.index + 1, progress.total)} of ${progress.total}${progress.current ? `: ${progress.current}` : ""}${time}…`}
      </p>
      {progress.budgetSeconds ? (
        <div className="h-1.5 w-full rounded-full bg-muted" role="progressbar" aria-label="Tuning time used"
          aria-valuemin={0} aria-valuemax={Math.round(progress.budgetSeconds)} aria-valuenow={Math.round(progress.elapsedSeconds ?? 0)}>
          <div className="h-1.5 rounded-full bg-foreground-subtle" style={{ width: `${Math.min(100, ((progress.elapsedSeconds ?? 0) / progress.budgetSeconds) * 100)}%` }} />
        </div>
      ) : null}
    </div>
  );
}

/** Speed (decode tok/s) against quality for every measured setting; the Pareto front is joined and each goal's pick is labelled. */
export function TuningParetoChart(props: { profile: OrvletEngineTuningProfile; onPick?(index: number): void }) {
  return <TuningParetoFrontierChart profile={props.profile} {...(props.onPick ? { onPick: props.onPick } : {})} />;
}

/** Every changed setting, why it was chosen and what it gained. */
export function TuningChangesTable(props: { profile: OrvletEngineTuningProfile }) {
  const changes = changedSettings(props.profile);
  if (changes.length === 0) return <p className="text-ui-sm text-foreground-subtle" data-testid="orvlet-engine-tuning-changes">No setting changed from the defaults.</p>;
  return (
    <table className="w-full text-left text-ui-sm text-foreground-subtle" data-testid="orvlet-engine-tuning-changes">
      <thead><tr><th className="font-medium">Setting</th><th className="font-medium">Default</th><th className="font-medium">Tuned</th><th className="font-medium">Gain</th><th className="font-medium">Why</th></tr></thead>
      <tbody>
        {changes.map((change) => (
          <tr key={change.knob}>
            <td>{change.knob}</td><td>{change.from ?? "default"}</td><td>{change.to}</td>
            <td>{change.gainPercent == null ? "—" : `${change.gainPercent >= 0 ? "+" : ""}${change.gainPercent}%`}</td>
            <td>{change.reason ?? ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** "Explain my settings": plain-language lines about what was tuned and why. */
export function TuningExplainPanel(props: { profile: OrvletEngineTuningProfile }) {
  return (
    <ul className="list-disc space-y-1 pl-5 text-ui-sm text-foreground-subtle" data-testid="orvlet-engine-tuning-explain">
      {explainSettings(props.profile).map((line) => <li key={line}>{line}</li>)}
    </ul>
  );
}
