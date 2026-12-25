// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import { describeOrvletEngineDraftTreeCalibration } from "@orvlet/shared/orvlet-engine-runtime";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";

/**
 * The draft-tree Calibrate action for a loaded MLX target with an EAGLE-3 head
 * (specs/orvlet-engine-dynamic-draft-trees.md, "Calibration"). The Host owns the measurement.
 */
export function DraftTreeCalibrateButton(props: {
  model: string;
  disabled: boolean;
  onBusy(busy: boolean): void;
  onState(state: OrvletEngineSupervisorState): void;
  onResult(line: string): void;
  onError(error: unknown): void;
}) {
  const { providerSettingsService } = useServices();
  const [running, setRunning] = useState(false);
  const calibrate = async () => {
    setRunning(true);
    props.onBusy(true);
    try {
      const view = await providerSettingsService.calibrateOrvletEngineDraftTree(props.model);
      props.onState(view.state);
      props.onResult(describeOrvletEngineDraftTreeCalibration(view.receipt));
    } catch (error) {
      props.onError(error);
    } finally {
      setRunning(false);
      props.onBusy(false);
    }
  };
  return (
    <Button type="button" variant="outline" size="sm" disabled={props.disabled || running}
      data-testid="orvlet-engine-calibrate-draft-tree"
      title="Measures this Mac's draft-tree costs for the loaded EAGLE-3 head and saves them"
      onClick={() => void calibrate()}>
      {running ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
      Calibrate draft trees
    </Button>
  );
}
