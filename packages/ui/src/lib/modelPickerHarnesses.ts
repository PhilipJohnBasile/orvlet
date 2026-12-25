// External harness runtimes in the model picker (specs/external-agents.md, "Harnesses in the model
// picker"). A harness is an external ACP agent or AG-UI endpoint installed on the machine running the
// workspace; picking one starts (or switches) the chat on it instead of Orvlet's model. Pure.
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";
import { aiCapabilitySummary } from "@orvlet/shared/ai-capability-limits";
import { acpAgentCapabilities, aguiAgentCapabilities, type AiCapabilities } from "@orvlet/shared/ai-participants";
import type { ModelSelectGroup, ModelSelectGroupItem } from "@/ModelConfigSelect.js";

export const HARNESS_PICKER_VALUE_PREFIX = "harness:";

export function harnessPickerValue(agentId: string): string {
  return `${HARNESS_PICKER_VALUE_PREFIX}${agentId}`;
}

/** The harness id of a picker value, or null for a model value. */
export function decodeHarnessPickerValue(value: string): string | null {
  return value.startsWith(HARNESS_PICKER_VALUE_PREFIX)
    ? value.slice(HARNESS_PICKER_VALUE_PREFIX.length) || null
    : null;
}

/** Why an agent cannot carry out a turn now, or null when it can (row 3226: every AI shows its availability). */
export function harnessUnavailableReason(agent: ExternalAgentListItem, workOffline = false): string | null {
  if (agent.blockedReason) return agent.blockedReason;
  if (agent.disabled) return "Turned off in Settings → Coding agents.";
  if (!agent.installed) return `Not installed. ${agent.installHint}`.trim();
  if (workOffline && agent.endpoint === undefined) return "Work offline is on: this agent may reach the network.";
  return null;
}

/**
 * What the picker shows an AI can do, read from its capability description and never from its name
 * (specs/multi-ai-chat.md, "Capabilities, not names").
 */
export function harnessCapabilityOptions(capabilities: AiCapabilities): string[] {
  return aiCapabilitySummary(capabilities);
}

/**
 * Every harness as one picker group: installed ones can be chosen, the others stay listed with the reason they
 * cannot be used (not installed, turned off, blocked by an administrator, Work offline).
 */
export function buildHarnessModelSelectGroup(
  agents: readonly ExternalAgentListItem[] | null | undefined,
  options: { workOffline?: boolean } = {},
): ModelSelectGroup | null {
  const all = agents ?? [];
  if (all.length === 0) return null;
  const items: ModelSelectGroupItem[] = all.map((agent) => {
    const reason = harnessUnavailableReason(agent, options.workOffline === true);
    const capabilities = harnessCapabilityOptions(agent.endpoint ? aguiAgentCapabilities() : acpAgentCapabilities());
    return {
      key: `harness:${agent.id}`,
      value: harnessPickerValue(agent.id),
      name: agent.title,
      title: reason ?? agent.commandLine ?? agent.endpoint ?? agent.installHint,
      badgeLabel: agent.endpoint ? "AG-UI" : "Agent",
      ...(reason ? { unavailableReason: reason } : { optionsLabel: capabilities.join(" · ") }),
    };
  });
  return { key: "external-harnesses", label: "External harnesses", placement: "agent", items };
}

/** The harness an item value names, from the catalog (a stale value names none). */
export function harnessForPickerValue(
  value: string,
  agents: readonly ExternalAgentListItem[] | null | undefined,
): ExternalAgentListItem | null {
  const id = decodeHarnessPickerValue(value);
  return id ? (agents ?? []).find((agent) => agent.id === id) ?? null : null;
}
