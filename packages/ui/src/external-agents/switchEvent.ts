// A harness chosen in the model picker of an open task (specs/external-agents.md, "Harnesses in the
// model picker"). The picker is deep in the composer; the task pane owns the v4 command dispatcher,
// so the choice travels as one window event and the pane switches the task's agent binding.
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";

export const EXTERNAL_AGENT_SWITCH_EVENT = "orvlet:external-agent-switch";

export interface ExternalAgentSwitchRequestDetail {
  id: string;
  title: string;
}

export function dispatchExternalAgentSwitch(agent: Pick<ExternalAgentListItem, "id" | "title">): void {
  window.dispatchEvent(
    new CustomEvent<ExternalAgentSwitchRequestDetail>(EXTERNAL_AGENT_SWITCH_EVENT, {
      detail: { id: agent.id, title: agent.title },
    }),
  );
}
