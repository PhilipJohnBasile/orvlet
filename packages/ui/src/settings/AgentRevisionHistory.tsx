/**
 * Revision history of agent profiles (specs/agent-profiles.md, "Revisions"): earlier versions of
 * the profile being edited, with View and Restore, and recently deleted profiles with Restore.
 * Everything is read from and written by the Host's subagents service.
 */
import { useCallback, useEffect, useState } from "react";
import { ORVLET_AGENT_PROVIDER, type AgentRevisionSummary, type AgentSummary, type DeletedAgentSummary } from "@orvlet/shared";
import type { ISubagentsService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";

const REASON_LABELS: Record<AgentRevisionSummary["reason"], string> = {
  edit: "Before an edit",
  delete: "Before it was deleted",
  restore: "Before a restore",
  rename: "Before a rename",
};

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

interface ScopeTarget {
  scope: "user" | "workspace";
  workspacePath?: string;
  workspaceIdentity?: string;
}

export function AgentRevisionHistory({
  service,
  agent,
  target,
  onRestored,
}: {
  service: ISubagentsService;
  agent: AgentSummary;
  target: ScopeTarget;
  onRestored: (agent: AgentSummary) => void | Promise<void>;
}) {
  const [revisions, setRevisions] = useState<AgentRevisionSummary[] | null>(null);
  const [open, setOpen] = useState(false);
  const [viewing, setViewing] = useState<{ id: string; content: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const fileTarget = { filePath: agent.path, ...target };

  const load = useCallback(async () => {
    try {
      setRevisions((await service.listAgentRevisions({ filePath: agent.path, ...target })).revisions);
    } catch (error) {
      logger.warn("[subagents] could not list revisions");
      toast(errorText(error), { variant: "warning" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, agent.path, target.scope, target.workspacePath]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const restore = async (revision: AgentRevisionSummary) => {
    setBusy(true);
    try {
      const result = await service.restoreAgentRevision({
        ...fileTarget,
        revisionId: revision.id,
        provider: ORVLET_AGENT_PROVIDER,
        agentId: agent.id,
      });
      toast(`Restored the version from ${new Date(revision.savedAt).toLocaleString()}.`);
      setViewing(null);
      await onRestored(result.agent);
      await load();
    } catch (error) {
      toast(errorText(error), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-border p-3" data-testid="agent-revision-history">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h4 className="text-ui-base font-medium text-foreground">History</h4>
          <p className="text-ui-sm text-foreground-subtle">Earlier versions of this profile, kept on this Mac each time it changes.</p>
        </div>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen((value) => !value)} data-testid="agent-revision-history-toggle">
          {open ? "Hide" : "Show history"}
        </Button>
      </div>
      {open ? (
        revisions === null ? (
          <p className="text-ui-sm text-foreground-subtle">Loading…</p>
        ) : revisions.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">No earlier versions yet.</p>
        ) : (
          <ul className="space-y-1">
            {revisions.map((revision) => (
              <li key={revision.id} className="space-y-1 rounded-md border border-border px-2 py-1" data-testid="agent-revision">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 text-ui-sm">
                    <span className="text-foreground">{new Date(revision.savedAt).toLocaleString()}</span>
                    <span className="text-foreground-subtle"> · {REASON_LABELS[revision.reason]}</span>
                    {revision.description ? <p className="truncate text-foreground-subtle">{revision.description}</p> : null}
                  </div>
                  <div className="flex gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void (async () => {
                          if (viewing?.id === revision.id) return setViewing(null);
                          try {
                            const { content } = await service.getAgentRevision({ ...fileTarget, revisionId: revision.id });
                            setViewing({ id: revision.id, content });
                          } catch (error) {
                            toast(errorText(error), { variant: "warning" });
                          }
                        })()
                      }
                    >
                      {viewing?.id === revision.id ? "Hide" : "View"}
                    </Button>
                    <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void restore(revision)} data-testid="agent-revision-restore">
                      Restore
                    </Button>
                  </div>
                </div>
                {viewing?.id === revision.id ? (
                  <pre className="max-h-64 overflow-auto rounded bg-muted p-2 font-mono text-ui-xs whitespace-pre-wrap select-text">{viewing.content}</pre>
                ) : null}
              </li>
            ))}
          </ul>
        )
      ) : null}
    </div>
  );
}

export function DeletedAgentProfiles({
  service,
  target,
  refreshKey,
  onRestored,
}: {
  service: ISubagentsService;
  target: ScopeTarget;
  /** Changes whenever the agent list was reloaded. */
  refreshKey: unknown;
  onRestored: () => void | Promise<void>;
}) {
  const [deleted, setDeleted] = useState<DeletedAgentSummary[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void service
      .listDeletedAgents(target)
      .then((result) => {
        if (active) setDeleted(result.agents);
      })
      .catch(() => {
        if (active) setDeleted([]);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, target.scope, target.workspacePath, refreshKey]);

  if (deleted.length === 0) return null;
  return (
    <section className="space-y-2" data-testid="deleted-agent-profiles">
      <h4 className="text-ui-base font-medium text-foreground">Recently deleted</h4>
      <ul className="space-y-1">
        {deleted.map((entry) => (
          <li key={entry.filePath} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2 py-1 text-ui-sm">
            <span className="min-w-0 truncate">
              <span className="text-foreground">{entry.name}</span>
              <span className="text-foreground-subtle"> · {REASON_LABELS[entry.latest.reason]} · {new Date(entry.latest.savedAt).toLocaleString()}</span>
            </span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void (async () => {
                  setBusy(true);
                  try {
                    await service.restoreAgentRevision({ filePath: entry.filePath, ...target, revisionId: entry.latest.id, provider: ORVLET_AGENT_PROVIDER });
                    toast(`Restored ${entry.name}.`);
                    await onRestored();
                  } catch (error) {
                    toast(errorText(error), { variant: "warning" });
                  } finally {
                    setBusy(false);
                  }
                })()
              }
            >
              Restore
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
