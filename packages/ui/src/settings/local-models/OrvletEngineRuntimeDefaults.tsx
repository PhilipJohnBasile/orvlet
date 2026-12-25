/** Runtime defaults block inside OrvletEngineCard (power mode, hybrid ANE+GPU acceleration, local API limits, idle draft-head training, presets, CoreML import). */
import type { OrvletEngineModel, OrvletEngineStatus, OrvletEngineSupervisorState } from "@orvlet/shared";
import { EngineRuntimePolicyRows } from "./EngineRuntimePolicyRows.js";
import { CoreMLArtifactImportRow } from "./CoreMLArtifactImportRow.js";
import { EngineDraftHeadSelfTraining } from "./EngineDraftHeadSelfTraining.js";
import { EngineLocalApiLimits } from "./EngineLocalApiLimits.js";
import { EngineDefaultThinkingBudgetRow } from "./EngineDefaultThinkingBudgetRow.js";
import { EnginePowerMode } from "./EnginePowerMode.js";
import { OrvletEnginePresets } from "./OrvletEnginePresets.js";

export function OrvletEngineRuntimeDefaults({
  models,
  memoryTotalBytes,
  status,
  disabled,
  onState,
  onError,
}: {
  models: readonly OrvletEngineModel[] | null;
  memoryTotalBytes?: number;
  status?: OrvletEngineStatus;
  disabled: boolean;
  onState: (state: OrvletEngineSupervisorState) => void;
  onError: (message: string) => void;
}) {
  return (
    <div className="space-y-2">
      <h2 className="text-ui-lg font-medium text-foreground">Runtime defaults</h2>
      <div className="border-t border-border">
        <EnginePowerMode showTopBorder={false} />
        <EngineLocalApiLimits />
        <EngineDefaultThinkingBudgetRow />
        <EngineRuntimePolicyRows status={status} disabled={disabled} onError={onError} />
        <EngineDraftHeadSelfTraining status={status?.draftHeadSelfTraining} onState={onState} />
        <OrvletEnginePresets
          models={models}
          memoryTotalBytes={memoryTotalBytes}
          presetErrors={status?.presetErrors}
        />
        <CoreMLArtifactImportRow disabled={disabled} onError={onError} />
      </div>
    </div>
  );
}
