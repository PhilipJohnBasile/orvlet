// The file editor toolbar's list of agents working in the file (specs/ghost-caret-indicators.md,
// "Display"): the same labels as the carets, readable by screen readers.
import { BotIcon } from "lucide-react";
import { agentPresenceText, type AgentPresence } from "./agentPresence.js";

export function AgentPresenceChip({ presences }: { presences: readonly AgentPresence[] }) {
  if (presences.length === 0) return null;
  const now = Date.now();
  const text = presences.map((presence) => agentPresenceText(presence, now)).join(", ");
  return (
    <span
      className="ml-2 flex min-w-0 max-w-72 items-center gap-1 overflow-hidden text-ui-sm text-foreground-subtle"
      data-testid="file-editor-agent-presence"
      role="status"
      title={`Agents here: ${text}`}
    >
      <BotIcon className="size-3 shrink-0" aria-hidden />
      <span className="truncate">Agents here: {text}</span>
    </span>
  );
}
