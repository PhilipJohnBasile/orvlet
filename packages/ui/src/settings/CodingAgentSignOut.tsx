// Sign out of a coding agent's own account (rows 3108, 3109, 3113): runs the tool's own sign-out command after the user
// approves the exact line. The tool forgets its own credentials; Orvlet stores none and keeps every task and its history.
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";

export function CodingAgentSignOut({ agent, busy, onSignOut }: { agent: Pick<ExternalAgentListItem, "id" | "title" | "installed" | "signOutCommand">; busy: boolean; onSignOut: (command: string) => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  if (!agent.installed || !agent.signOutCommand) return null;
  return (
    <div className="space-y-1" data-testid={`settings-coding-agent-signout-${agent.id}`}>
      {confirming ? (
        <>
          <p className="break-all font-mono text-ui-sm text-foreground select-text">This runs the tool's own sign-out command, now: {agent.signOutCommand}. Your tasks and their history stay.</p>
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={busy} data-testid={`settings-coding-agent-signout-confirm-${agent.id}`} onClick={() => { setConfirming(false); void onSignOut(agent.signOutCommand!); }}>Sign out</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
          </div>
        </>
      ) : (
        <Button type="button" size="sm" variant="ghost" disabled={busy} data-testid={`settings-coding-agent-signout-open-${agent.id}`} onClick={() => setConfirming(true)}>Sign out…</Button>
      )}
    </div>
  );
}
