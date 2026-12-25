// `/agent <id>` (specs/external-agents.md, "Switching agents in a task"): a desktop app command that
// switches who carries out the open task's next turns. Nothing is sent to a model; the runtime
// validates the agent and refuses while a turn runs.
import { useCallback, useMemo } from "react";
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";
import { evaluateAiEgress } from "@orvlet/shared/ai-egress";
import type { AiAttribution } from "@orvlet/shared/ai-participants";
import { toast } from "@/components/ui/toast.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";

const AGENT_RE = /^\/agent(?:\s+(\S+))?\s*$/i;
export const ORVLET_AGENT_ID = "orvlet";

/** `/agent` with no argument, `/agent orvlet` or `/agent <id>`; null for other text. */
export function parseAgentSwitchCommand(text: string): { target: string | null } | null {
  const match = AGENT_RE.exec(text.trim());
  if (!match) return null;
  return { target: match[1]?.toLowerCase() ?? null };
}

/** The agents offered: Orvlet and every installed entry, except the current one. */
export function agentSwitchChoices(
  agents: readonly ExternalAgentListItem[],
  currentExternalAgentId: string | null,
): Array<{ id: string; title: string }> {
  const current = agents.find((agent) => agent.id === currentExternalAgentId);
  // Instances of one integration share a task only when their threads live in the same folder (rows 3066, 3067).
  const compatible = (agent: ExternalAgentListItem): boolean =>
    !current ||
    agent.id === current.id ||
    (agent.integration ?? agent.id) !== (current.integration ?? current.id) ||
    agent.accountHome === undefined ||
    current.accountHome === undefined ||
    agent.accountHome === current.accountHome;
  const choices = [
    { id: ORVLET_AGENT_ID, title: "Orvlet" },
    ...agents.filter((agent) => agent.installed && compatible(agent)).map((agent) => ({ id: agent.id, title: agent.title })),
  ];
  return choices.filter((choice) => choice.id !== (currentExternalAgentId ?? ORVLET_AGENT_ID));
}

/** What the user is told after a switch, before the next message sends the conversation (row 3230). */
export function switchedMessage(choice: { id: string; title: string }): string {
  const base = `${choice.title} carries out this task from the next message.`;
  if (choice.id === ORVLET_AGENT_ID) return base;
  const to: AiAttribution = { runner: "external", id: choice.id, integration: choice.id, title: choice.title, location: "agent" };
  const decision = evaluateAiEgress({ ...to, id: ORVLET_AGENT_ID, runner: "orvlet", title: "Orvlet" }, to, { workOffline: false, restrictedProfile: false });
  return decision.allowed && decision.notice ? `${base} ${decision.notice.message}` : base;
}

export function useAgentSwitchCommands(input: {
  sessionId: string | null;
  cliSlashCommandNames: ReadonlySet<string>;
  agents: readonly ExternalAgentListItem[] | null;
  currentExternalAgentId: string | null;
  running: boolean;
  switchAgent: (externalAgent: { id: string; worktree: boolean } | null) => Promise<void>;
}): {
  appCommands: AppSlashCommand[];
  handleCommandText: (text: string, attachments: number) => "sent" | "blocked" | null;
} {
  const { sessionId, cliSlashCommandNames, agents, currentExternalAgentId, running, switchAgent } = input;
  const choices = useMemo(
    () => agentSwitchChoices(agents ?? [], currentExternalAgentId),
    [agents, currentExternalAgentId],
  );

  const run = useCallback(
    (id: string) => {
      const choice = choices.find((entry) => entry.id === id);
      if (!choice) {
        toast(`There is no installed agent named ${id}. Try /agent orvlet or an agent from Settings → Coding agents.`);
        return;
      }
      if (running) {
        toast("Stop the running turn before switching agents.");
        return;
      }
      // The switched-to agent continues in the task's own folder, where the conversation's earlier
      // changes are (a separate worktree would not contain them).
      void switchAgent(choice.id === ORVLET_AGENT_ID ? null : { id: choice.id, worktree: false })
        .then(() => toast(switchedMessage(choice)))
        .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), { variant: "warning" }));
    },
    [choices, running, switchAgent],
  );

  const handleCommandText = useCallback(
    (text: string, attachments: number): "sent" | "blocked" | null => {
      const parsed = parseAgentSwitchCommand(text);
      if (!parsed || !sessionId || cliSlashCommandNames.has("agent")) return null;
      if (attachments > 0) {
        toast("/agent does not take attachments.");
        return "blocked";
      }
      if (!parsed.target) {
        toast(`Type /agent and one of: ${choices.map((choice) => choice.id).join(", ")}.`);
        return "blocked";
      }
      run(parsed.target);
      return "sent";
    },
    [choices, cliSlashCommandNames, run, sessionId],
  );

  const appCommands = useMemo<AppSlashCommand[]>(() => {
    if (!sessionId || cliSlashCommandNames.has("agent")) return [];
    return choices.map((choice) => ({
      value: `agent ${choice.id}`,
      description: `Switch this task to ${choice.title}`,
      keywords: ["agent", "switch", "handoff", choice.id, choice.title.toLowerCase()],
      run: () => run(choice.id),
    }));
  }, [choices, cliSlashCommandNames, run, sessionId]);

  return useMemo(() => ({ appCommands, handleCommandText }), [appCommands, handleCommandText]);
}
