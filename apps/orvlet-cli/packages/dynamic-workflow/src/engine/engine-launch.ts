// ============================================================
// run-launched: guest data of a started run → event
// ============================================================
// The engine does not read this metadata (checkpoints, phase tables, parallel tables, subagent selection); it is only followed when building the run the first time.
// `run-started` is emitted once (engine.ts). Keeping engine.ts and types.ts as separate modules still holds.
// Kept within the 400-line lint limit—these are files that grow on both sides at the same time.

import type { RunEvent } from "./types.js";

/**
 * Guest data of the started run carried by `run-launched` (EngineConfig.launch): the checkpoint `inputId`,
 * the declared `phaseNames`, the matched position `phaseAlongside`, the subagent selected for this run
 * `subagentModel`, and the script path the checkpoint came from `scriptPath`. The engine does not read these five—the types are
 * defined in types.ts by the note on `run-launched`.
 */
export interface RunLaunchConfig {
  inputId: string;
  phaseNames?: string[];
  subagentModel?: string;
  /** Absolute path of this run's script file. */
  scriptPath?: string;
  phaseAlongside?: number[][];
}

/**
 * Launch data is passed to `run-launched`. For omitted keys, **absence** is not the same as an undefined value: the reading side
 * (AmendWorkflow's three-state projection) treats "not set" and "set to empty" as two different things.
 */
export function runLaunchedEvent(
  launch: RunLaunchConfig,
  origin: { toolCallId?: string | undefined; parentSessionId?: string | undefined },
): RunEvent {
  const { inputId, phaseNames, subagentModel, scriptPath, phaseAlongside } = launch;
  return {
    type: "run-launched",
    inputId,
    ...(origin.toolCallId === undefined ? {} : { toolCallId: origin.toolCallId }),
    ...(origin.parentSessionId === undefined ? {} : { parentSessionId: origin.parentSessionId }),
    ...(phaseNames === undefined ? {} : { phaseNames }),
    ...(subagentModel === undefined ? {} : { subagentModel }),
    ...(scriptPath === undefined ? {} : { scriptPath }),
    ...(phaseAlongside === undefined ? {} : { phaseAlongside }),
  };
}
