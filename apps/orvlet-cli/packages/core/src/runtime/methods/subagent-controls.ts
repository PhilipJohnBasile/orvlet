// A task's delegation controls (specs/subagent-delegation-controls.md): the delegation mode, the
// runaway caps and the notice a cap shows. Runtime-only; the user's config file and the host set them
// when the task starts, and a host can change them for the live task.
import {
  isSubagentDelegationMode,
  taskBudgetFor,
  DEFAULT_SUBAGENT_DELEGATION_MODE,
  type CapRefusal,
  type SubagentCapsConfig,
  type SubagentDelegationMode,
} from "../../subagent/delegation.js";
import type { AgentRuntimeInternal } from "../internal.js";

export function getSubagentDelegation(this: AgentRuntimeInternal): SubagentDelegationMode {
  return this.config.subagents?.delegation ?? DEFAULT_SUBAGENT_DELEGATION_MODE;
}

/** Applies at the next model request; a turn's own setting still wins for that turn. */
export function setSubagentDelegation(this: AgentRuntimeInternal, mode: SubagentDelegationMode): void {
  if (!isSubagentDelegationMode(mode)) throw new Error(`Unknown delegation mode: ${String(mode)}`);
  this.config.subagents = { ...this.config.subagents, delegation: mode };
}

export function getSubagentLimits(this: AgentRuntimeInternal) {
  return taskBudgetFor(this).snapshot();
}

export function setSubagentCaps(this: AgentRuntimeInternal, caps: SubagentCapsConfig): void {
  this.config.subagents = { ...this.config.subagents, caps };
  taskBudgetFor(this).setCaps(caps);
}

/** Clearing the task starts the counts again. */
export function resetSubagentLimits(this: AgentRuntimeInternal): void {
  taskBudgetFor(this).reset();
}

/** Shows the user a notice when a cap refuses a subagent or a web search. */
export function installSubagentCapNotice(
  runtime: AgentRuntimeInternal,
  notify: (refusal: CapRefusal) => void,
): void {
  taskBudgetFor(runtime).setRefusalListener(notify);
}
