import type { SessionModePort } from "./deps.js";
import type { AgentRuntimeInternal } from "./internal.js";
import {
  applyRuntimeExecutionState,
  readRuntimeExecutionState,
  readRuntimePermissionMode,
} from "./execution-state.js";
import { unattendedEffectiveMode } from "./unattended-mode-latch.js";

export function createRuntimeSessionModePort(runtime: AgentRuntimeInternal): SessionModePort {
  return {
    supportsPermissionFullAccess: () => Boolean(runtime.sessionStore?.commitPermissionFullAccess),
    // No Full access in an unattended turn (row #3453).
    getMode: () => unattendedEffectiveMode(runtime, readRuntimePermissionMode(runtime)),
    getPrePlanMode: () => undefined,
    isPlanEnabled: () => readRuntimeExecutionState(runtime).planEnabled,
    getReadOnlyProfileName: () =>
      runtime.config.agentProfile?.readOnly === true ? runtime.config.agentProfile.name : undefined,
    async enterPlanMode(input) {
      const previous = readRuntimeExecutionState(runtime);
      const next = await applyRuntimeExecutionState(
        runtime,
        { planEnabled: true },
        { ...input, source: "tool" },
      );
      return { ...next, previousMode: previous.mode, previousPlanEnabled: previous.planEnabled };
    },
    async exitPlanMode(input) {
      const previous = readRuntimeExecutionState(runtime);
      if (!previous.planEnabled) {
        throw new Error(
          "You are not in plan mode. This tool is only for exiting plan mode after writing a plan. If your plan was already approved, continue with implementation.",
        );
      }

      const next = await applyRuntimeExecutionState(
        runtime,
        { planEnabled: false },
        { ...input, source: "tool" },
      );
      return { ...next, previousMode: previous.mode, previousPlanEnabled: true };
    },
  };
}
