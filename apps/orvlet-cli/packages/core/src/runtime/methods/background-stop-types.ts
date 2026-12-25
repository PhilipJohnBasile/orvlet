// ============================================================
// Shared types for the stop branches
// ============================================================
// Extracted from background.ts; shared between it and all stop branch modules split out by RuntimeTaskType
// (see background-stop-dynamic-workflow.ts). Kept separate so branch modules do not need to import
// background.ts, avoiding circular imports and limiting background.ts size.
//
// background.ts still re-exports these names, so agent-runtime.ts /
// internal-turn-methods.ts existing import paths remain unchanged.

import type { BackgroundTaskInfo, BackgroundTaskInfoStatus } from "../deps.js";
import type { RuntimeTaskSnapshot, RuntimeTaskType } from "../../runtime-task/registry.js";
import type { TraceContext } from "../deps.js";

export type RuntimeBackgroundStopFailureReason =
  | "background_task_cancel_not_supported"
  | "background_task_not_found"
  | "background_task_not_running";

export type RuntimeBackgroundStopStatus = BackgroundTaskInfoStatus | RuntimeTaskSnapshot["status"];

export type RuntimeBackgroundStopResult =
  | {
      alreadyTerminal?: boolean;
      command?: string;
      ok: true;
      status: RuntimeBackgroundStopStatus;
      taskId: string;
      type: RuntimeTaskType;
    }
  | {
      reason: RuntimeBackgroundStopFailureReason;
      ok: false;
      status?: RuntimeBackgroundStopStatus;
      taskId: string;
      type?: RuntimeTaskType;
    };

/**
 * GUI / background panel
 * `runtime.cancelBackgroundTask` takes `"user"`, while the model's `TaskStop` takes `"model"`; the operating
 * system's cleanup routes don't fill it. The dwf branch recorded it in the registry, and the final notification says to the model "This is the user's
 * decision, don't recover yourself."
 */
export type RuntimeBackgroundStopInitiator = "user" | "model";

export interface RuntimeBackgroundStopOptions {
  initiator?: RuntimeBackgroundStopInitiator;
  strict?: boolean;
  traceContext?: TraceContext;
}

export interface RuntimeBackgroundStopTarget {
  currentStatus: RuntimeBackgroundStopStatus | undefined;
  existing: BackgroundTaskInfo | undefined;
  registryTask: RuntimeTaskSnapshot | undefined;
  taskId: string;
  taskType: RuntimeTaskType | undefined;
}

/** The taskType of the stop target has already been determined; each branch module accepts only this form. */
export type TypedRuntimeBackgroundStopTarget = RuntimeBackgroundStopTarget & {
  taskType: RuntimeTaskType;
};
