// Task menu → Compact agent context / Restart agent session (specs/external-agents.md). Shown only
// while the pane that shows the task reports an external agent; an Orvlet task has no entry.
import { Minimize2Icon, RotateCcwIcon } from "lucide-react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import {
  compactTargetKey,
  requestCompactExternalAgent,
  requestRestartExternalAgent,
  useExternalAgentCompactStateStore,
  type ExternalAgentCompactTarget,
} from "@/v4/externalAgentCompactRequests.js";

export function TaskAgentCompactMenuItem(target: ExternalAgentCompactTarget) {
  const state = useExternalAgentCompactStateStore((store) => store.byTaskKey[compactTargetKey(target)]);
  if (!state) return null;
  return (
    <DropdownMenuItem
      data-testid="task-menu-compact-agent-context"
      onSelect={() => {
        if (!requestCompactExternalAgent(target)) {
          toast("Open the task to compact its agent's context.");
        }
      }}
    >
      <Minimize2Icon className="size-4" aria-hidden="true" />
      <span className="flex-1">Compact {state.agentTitle} context…</span>
    </DropdownMenuItem>
  );
}

export function TaskAgentRestartMenuItem(target: ExternalAgentCompactTarget) {
  const state = useExternalAgentCompactStateStore((store) => store.byTaskKey[compactTargetKey(target)]);
  if (!state) return null;
  return (
    <DropdownMenuItem
      data-testid="task-menu-restart-agent-session"
      onSelect={() => {
        if (!requestRestartExternalAgent(target)) {
          toast("Open the task to restart its agent session.");
        }
      }}
    >
      <RotateCcwIcon className="size-4" aria-hidden="true" />
      <span className="flex-1">Restart {state.agentTitle} session</span>
    </DropdownMenuItem>
  );
}
