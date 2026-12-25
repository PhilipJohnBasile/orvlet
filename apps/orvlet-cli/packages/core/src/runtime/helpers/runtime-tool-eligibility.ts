import type { AgentRuntimeInternal } from "../internal.js";
import type { AgentRuntimeDeps } from "../types.js";
import { createComputerUseGroundingModelPort } from "../computer-use-grounding-model.js";
import { createScamReviewVisionPort } from "../scam-review-vision.js";

export function isMainSessionTask(runtime: AgentRuntimeInternal): boolean {
  const taskType = runtime.config.taskType;
  return taskType !== "subagent_child" && taskType !== "workflow_child" && taskType !== "nested_workflow_child";
}

export function resolveRuntimeBrowserUseEnabled(
  runtime: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
): boolean {
  return (
    runtime.config.runtimeFeatures?.browserUse === true && deps.browserControlPort !== undefined
  );
}

/** The Computer Use ports of a task's tool executor; the local vision grounding route needs a live catalog. */
export function runtimeComputerUsePorts(runtime: AgentRuntimeInternal, deps: Pick<AgentRuntimeDeps, "computerUsePort" | "modelCatalogPort">, enabled: boolean) {
  return {
    computerUsePort: enabled ? deps.computerUsePort : undefined,
    ...(enabled && deps.modelCatalogPort ? { computerUseGroundingModelPort: createComputerUseGroundingModelPort(runtime) } : {}),
  };
}

/**
 * Every local-vision port of a task's tool executor (specs/scam-review.md): computer-use
 * grounding plus the scam_review screenshot transcription route. One spread at the call site.
 */
export function runtimeLocalVisionPorts(runtime: AgentRuntimeInternal, deps: Pick<AgentRuntimeDeps, "computerUsePort" | "modelCatalogPort">, computerUseEnabled: boolean) {
  return {
    ...runtimeComputerUsePorts(runtime, deps, computerUseEnabled),
    ...(deps.modelCatalogPort ? { scamReviewVisionPort: createScamReviewVisionPort(runtime) } : {}),
  };
}
