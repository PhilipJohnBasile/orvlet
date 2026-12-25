// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { useState } from "react";
import { describeTuningKnobs, type OrvletEngineTuningGoal, type OrvletEngineTuningProfile } from "@orvlet/shared/orvlet-engine-tuning";
import { Button } from "@/components/ui/button.js";
import { TuningChangesTable, TuningExplainPanel, TuningParetoChart } from "./TuningV2Parts.js";
import { goalPicks, GOAL_LABELS } from "./tuningV2Model.js";

function rate(value: number | null | undefined): string {
  return value == null ? "—" : value.toFixed(1);
}

/** The saved profile: applied line, before/after table, Pareto chart, changed settings, per-goal Apply and the explain panel. */
export function TuningResultView(props: { profile: OrvletEngineTuningProfile; disabled: boolean; onApply(goal: OrvletEngineTuningGoal): void; onRetune(): void }) {
  const { profile } = props;
  const [explain, setExplain] = useState(false);
  const picks = Object.entries(goalPicks(profile)) as Array<[OrvletEngineTuningGoal, number]>;
  const distinct = new Set(picks.map(([, index]) => index)).size;
  return (
    <div className="space-y-2 text-ui-sm" data-testid="orvlet-engine-tuning-result">
      {profile.stale ? (
        <p className="flex flex-wrap items-center gap-2 text-foreground" data-testid="orvlet-engine-tuning-stale">
          {profile.staleReasons?.length ? `${profile.staleReasons.join(" ")} Tune again to keep the best settings.` : "The engine or the model changed since this was tuned."}
          <Button type="button" variant="outline" size="sm" disabled={props.disabled} data-testid="orvlet-engine-retune" onClick={props.onRetune}>Re-tune now</Button>
        </p>
      ) : null}
      <p className="text-foreground">
        {`Applied: ${describeTuningKnobs(profile.chosen)} (goal ${GOAL_LABELS[profile.goal]?.toLowerCase() ?? profile.goal}, tuned ${profile.createdAt.slice(0, 10)} on ${profile.key.chip}).`}
      </p>
      <table className="w-full text-left text-foreground-subtle">
        <thead>
          <tr><th className="font-medium">Tokens per second</th><th className="font-medium">Before</th><th className="font-medium">After</th></tr>
        </thead>
        <tbody>
          <tr><td>Prompt, 512 tokens</td><td>{rate(profile.baseline.shortPrefillTokensPerSecond)}</td><td>{rate(profile.result.shortPrefillTokensPerSecond)}</td></tr>
          <tr><td>Generate after 512</td><td>{rate(profile.baseline.shortDecodeTokensPerSecond)}</td><td>{rate(profile.result.shortDecodeTokensPerSecond)}</td></tr>
          <tr><td>Prompt, 16K tokens</td><td>{rate(profile.baseline.longPrefillTokensPerSecond)}</td><td>{rate(profile.result.longPrefillTokensPerSecond)}</td></tr>
          <tr><td>Generate after 16K</td><td>{rate(profile.baseline.longDecodeTokensPerSecond)}</td><td>{rate(profile.result.longDecodeTokensPerSecond)}</td></tr>
        </tbody>
      </table>
      <p className="text-foreground-subtle">
        {`Tried ${profile.candidates.length} settings; ${profile.candidates.filter((c) => c.status === "rejected").length} gave different output and ${profile.candidates.filter((c) => c.status === "unsupported").length} were not supported by this model.`}
      </p>
      <TuningParetoChart profile={profile} />
      <TuningChangesTable profile={profile} />
      {distinct > 1 ? (
        <div className="flex flex-wrap items-center gap-2" data-testid="orvlet-engine-tuning-apply-row">
          <span className="text-foreground-subtle">Use the pick for</span>
          {picks.map(([goal]) => (
            <Button key={goal} type="button" variant="outline" size="sm" disabled={props.disabled || goal === profile.goal}
              data-testid={`orvlet-engine-tuning-apply-${goal}`} onClick={() => props.onApply(goal)}>
              {goal === profile.goal ? `${GOAL_LABELS[goal]} (applied)` : `Apply ${GOAL_LABELS[goal].toLowerCase()}`}
            </Button>
          ))}
        </div>
      ) : null}
      <Button type="button" variant="outline" size="sm" data-testid="orvlet-engine-tuning-explain-toggle" aria-expanded={explain} onClick={() => setExplain((open) => !open)}>
        {explain ? "Hide explanation" : "Explain my settings"}
      </Button>
      {explain ? <TuningExplainPanel profile={profile} /> : null}
    </div>
  );
}
