// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Fleet destination (row 3496, specs/multi-agent-surface-consolidation-row3496.md).
 * The FleetCapacityPlannerCard is the Fleet surface: reachable from the
 * Workbench Council drawer capacity tab and as a standalone surface. Props
 * and behaviour are unchanged; this wrapper only marks the destination.
 */
import { FleetCapacityPlannerCard, type FleetCapacityPlannerCardProps } from "./FleetCapacityPlannerCard.js";

export function FleetSurface(props: FleetCapacityPlannerCardProps) {
  return (
    <div data-surface="fleet">
      <FleetCapacityPlannerCard {...props} />
    </div>
  );
}
