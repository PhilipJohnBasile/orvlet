// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Full 6-panel Engine Explainability & Interactive Charts Suite (specs/engine-model-tuning.md).
// Coordinates candidate selection between Pareto, Memory/Speed, and the Candidate Ledger.
import { useState } from "react";
import type { OrvletEngineTuningGoal, OrvletEngineTuningProfile } from "@orvlet/shared/orvlet-engine-tuning";
import { TuningBeforeAfterChart } from "./TuningBeforeAfterChart.js";
import { TuningContextScalingChart } from "./TuningContextScalingChart.js";
import { TuningDecisionAuditPanel } from "./TuningDecisionAuditPanel.js";
import { TuningGainWaterfallChart } from "./TuningGainWaterfallChart.js";
import { TuningMemorySpeedChart } from "./TuningMemorySpeedChart.js";
import { TuningParetoFrontierChart } from "./TuningParetoFrontierChart.js";

export function TuningExplainabilitySuite({
  profile,
  disabled,
  onApply,
}: {
  readonly profile: OrvletEngineTuningProfile;
  readonly disabled: boolean;
  readonly onApply: (goal: OrvletEngineTuningGoal) => void;
}) {
  const [selectedCandidateIndex, setSelectedCandidateIndex] = useState<number | null>(null);

  return (
    <div className="space-y-4" data-testid="tuning-explainability-suite">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <TuningGainWaterfallChart profile={profile} />
        <TuningParetoFrontierChart
          profile={profile}
          selectedIndex={selectedCandidateIndex}
          onPick={setSelectedCandidateIndex}
          onApply={onApply}
          disabled={disabled}
          showApplyRow
        />
        <TuningBeforeAfterChart profile={profile} />
        <TuningContextScalingChart profile={profile} />
      </div>

      <TuningMemorySpeedChart
        profile={profile}
        selectedIndex={selectedCandidateIndex}
        onPick={setSelectedCandidateIndex}
      />

      <TuningDecisionAuditPanel
        profile={profile}
        selectedIndex={selectedCandidateIndex}
        onSelectCandidate={setSelectedCandidateIndex}
        defaultLedgerOpen
      />
    </div>
  );
}
