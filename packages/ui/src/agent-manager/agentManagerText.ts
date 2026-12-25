// Agent Manager text (specs/agent-manager.md): row metadata, accessible names and the count summary.
// Pure; the caller passes the window's message formatter.
import { formatModelDisplayName } from "@orvlet/shared";
import {
  formatAgentManagerDuration,
  formatAgentManagerTokens,
  formatAgentManagerToolName,
  type AgentManagerEntry,
  type AgentManagerFilter,
  type AgentManagerStatus,
} from "@/agent-manager/agentManagerModel.js";

export type AgentManagerFormat = (id: string, values?: Record<string, string | number>) => string;

export function agentManagerStatusLabel(format: AgentManagerFormat, status: AgentManagerStatus): string {
  return format(`agentManager.status.${status}`);
}

export function agentManagerTitle(format: AgentManagerFormat, entry: Pick<AgentManagerEntry, "title">): string {
  return entry.title || format("agentManager.untitled");
}

/** "Running for 3m", "Waiting for 45s" or "Finished 2h ago". */
export function agentManagerElapsedText(
  format: AgentManagerFormat,
  entry: Pick<AgentManagerEntry, "status" | "since">,
  now: number,
): string {
  const duration = formatAgentManagerDuration(now - entry.since);
  if (entry.status === "running") return format("agentManager.meta.running", { duration });
  if (entry.status === "approval" || entry.status === "question") {
    return format("agentManager.meta.waiting", { duration });
  }
  return format("agentManager.meta.finished", { duration });
}

/** What the agent is doing now: the running tool, else the plan step, else the workflow phase. */
export function agentManagerStepText(
  format: AgentManagerFormat,
  entry: Pick<AgentManagerEntry, "currentTool" | "currentStep" | "currentPhase">,
): string | null {
  if (entry.currentTool) {
    return format("agentManager.meta.tool", { tool: formatAgentManagerToolName(entry.currentTool) });
  }
  if (entry.currentStep) return format("agentManager.meta.step", { step: entry.currentStep });
  if (entry.currentPhase) return format("agentManager.meta.phase", { phase: entry.currentPhase });
  return null;
}

export function agentManagerTokensText(
  format: AgentManagerFormat,
  tokens: AgentManagerEntry["tokens"],
): string | null {
  if (!tokens) return null;
  return format("agentManager.meta.tokens", {
    count: formatAgentManagerTokens(tokens.input + tokens.output),
  });
}

export function agentManagerFilesText(format: AgentManagerFormat, count: number | undefined): string | null {
  if (!count) return null;
  return count === 1
    ? format("agentManager.meta.filesOne")
    : format("agentManager.meta.filesMany", { count });
}

export function agentManagerSubagentsText(format: AgentManagerFormat, running: number): string | null {
  if (running <= 0) return null;
  return running === 1
    ? format("agentManager.meta.subagentRunningOne")
    : format("agentManager.meta.subagentsRunning", { count: running });
}

/** The model as the composer shows it: provider display name and short model name. */
export function agentManagerModelText(entry: Pick<AgentManagerEntry, "model" | "modelLabel">): string | null {
  if (entry.modelLabel) return entry.modelLabel;
  return entry.model ? formatModelDisplayName(entry.model) : null;
}

/** The row's secondary line, most useful first; fields without a value are left out. */
export function agentManagerMetaParts(
  format: AgentManagerFormat,
  entry: AgentManagerEntry,
  now: number,
  options: { hideProvider?: boolean } = {},
): string[] {
  return [
    agentManagerElapsedText(format, entry, now),
    agentManagerStepText(format, entry),
    options.hideProvider && entry.modelShortLabel ? entry.modelShortLabel : agentManagerModelText(entry),
    agentManagerTokensText(format, entry.tokens),
    agentManagerFilesText(format, entry.changedFiles),
    agentManagerSubagentsText(format, entry.subagentsRunning),
    entry.branch ?? null,
    entry.automationId ? format("agentManager.meta.scheduled") : null,
  ].filter((part): part is string => Boolean(part));
}

/** The option's accessible name: every visible fact, status in words, with the project. */
export function agentManagerAccessibleLabel(
  format: AgentManagerFormat,
  entry: AgentManagerEntry,
  projectLabel: string,
  now: number,
): string {
  const tokens = entry.tokens
    ? format("agentManager.meta.tokensDetail", {
        input: formatAgentManagerTokens(entry.tokens.input),
        output: formatAgentManagerTokens(entry.tokens.output),
      })
    : null;
  return [
    agentManagerTitle(format, entry),
    agentManagerStatusLabel(format, entry.status),
    projectLabel,
    entry.model ? format("agentManager.meta.model", { model: agentManagerModelText(entry) ?? "" }) : null,
    agentManagerElapsedText(format, entry, now),
    agentManagerStepText(format, entry),
    tokens,
    agentManagerFilesText(format, entry.changedFiles),
    entry.branch ? format("agentManager.project.branch", { branch: entry.branch }) : null,
    agentManagerSubagentsText(format, entry.subagentsRunning),
    entry.automationId ? format("agentManager.meta.scheduled") : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(", ");
}

/** "2 running, 1 needs you, 1 failed", or a sentence when nothing is active. */
export function agentManagerSummaryText(
  format: AgentManagerFormat,
  counts: Record<AgentManagerFilter, number>,
): string {
  const parts = [
    counts.running > 0 ? format("agentManager.summary.running", { count: counts.running }) : null,
    counts.needsYou === 1
      ? format("agentManager.summary.needsYouOne")
      : counts.needsYou > 1
        ? format("agentManager.summary.needsYouMany", { count: counts.needsYou })
        : null,
    counts.failed > 0 ? format("agentManager.summary.failed", { count: counts.failed }) : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(", ") : format("agentManager.summary.idle");
}
