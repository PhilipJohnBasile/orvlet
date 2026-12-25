// The agent card's "List sessions" for the current project (row 3101, specs/external-agents.md "Native sessions"): the sessions the agent
// itself holds for this project, with Import. Import prepares a new-task draft bound to that native session (the first message continues
// it, and the task is remembered as the import); a session already imported shows Open task instead, so importing never duplicates.
import { useState } from "react";
import type { AgentNativeSession } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { requestOpenTaskFromNotification } from "@/notification-center/notificationOpenRequest.js";
import { requestOpenProjectNewTask } from "@/lib/projectNewTaskEvents.js";
import { useDraftExternalAgentStore } from "@/store/draftExternalAgentStore.js";
import { toast } from "@/components/ui/toast.js";

export function AgentSessionsPanel({
  agentId,
  agentTitle,
  workspacePath,
  workspaceKey,
  list,
}: {
  agentId: string;
  agentTitle: string;
  workspacePath: string;
  workspaceKey: string;
  list: (id: string, workspacePath: string) => Promise<AgentNativeSession[]>;
}) {
  const [sessions, setSessions] = useState<AgentNativeSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      setSessions(await list(agentId, workspacePath));
    } catch (caught) {
      setSessions(null);
      setError(caught instanceof Error ? caught.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "") : "Could not list the sessions.");
    } finally {
      setBusy(false);
    }
  };
  const importSession = (session: AgentNativeSession) => {
    useDraftExternalAgentStore.getState().choose(workspaceKey, { agentId, title: agentTitle, useWorktree: false, nativeSessionId: session.sessionId });
    requestOpenProjectNewTask({ workspacePath });
    toast(`Type your next message to continue ${session.title ?? "that session"} with ${agentTitle}. It becomes one task bound to that session.`);
  };
  return (
    <div className="pb-2" data-testid={`settings-coding-agent-sessions-${agentId}`}>
      <Button type="button" variant="outline" size="sm" disabled={busy} data-testid={`settings-coding-agent-sessions-list-${agentId}`} onClick={() => void load()}>
        List sessions in this project
      </Button>
      {error ? <p className="pt-1 text-ui-sm text-destructive" role="alert" data-testid={`settings-coding-agent-sessions-error-${agentId}`}>{error}</p> : null}
      {sessions?.length === 0 ? <p className="pt-1 text-ui-sm text-foreground-subtle" data-testid={`settings-coding-agent-sessions-empty-${agentId}`}>{agentTitle} has no sessions for this project.</p> : null}
      <ul className="flex flex-col gap-1 pt-1">
        {sessions?.map((session) => (
          <li key={session.sessionId} className="flex flex-wrap items-center gap-2 text-ui-sm" data-testid={`settings-coding-agent-session-${agentId}-${session.sessionId}`}>
            <span className="min-w-0 flex-1 truncate">{session.title ?? "(no title)"}</span>
            {session.updatedAt ? <span className="text-foreground-subtle">{new Date(session.updatedAt).toLocaleString()}</span> : null}
            {session.importedTaskId ? (
              <Button type="button" variant="secondary" size="sm" data-testid={`settings-coding-agent-session-open-${agentId}-${session.sessionId}`} onClick={() => void requestOpenTaskFromNotification(session.importedTaskId!)}>Open task</Button>
            ) : (
              <Button type="button" variant="secondary" size="sm" data-testid={`settings-coding-agent-session-import-${agentId}-${session.sessionId}`} onClick={() => importSession(session)}>Import</Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
