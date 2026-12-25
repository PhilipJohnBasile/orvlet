/**
 * Settings → Coding agents → Run in a terminal (specs/agent-launchers.md, "Terminal agents"): start
 * a coding agent installed on this Mac, as it is, in a terminal tab of the active local project. The
 * agent uses its own sign-in and settings; Orvlet passes nothing to it and writes nothing.
 */
import { useCallback, useEffect, useState } from "react";
import type { TerminalAgentListItem } from "@orvlet/shared/agent-launcher-extras";
import { AgentProviderIcon } from "@/components/ui/AgentProviderIcon.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { requestAgentLaunchTerminal } from "@/agent-launchers/agentLaunchRequests.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { errorText, isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

/** Installed agents first, then alphabetical. */
export function sortTerminalAgents(items: readonly TerminalAgentListItem[]): TerminalAgentListItem[] {
  return [...items].sort(
    (left, right) => Number(right.installed) - Number(left.installed) || left.title.localeCompare(right.title),
  );
}

export function TerminalAgentsSection({
  workspacePath,
  workspaceIdentity,
  onLeaveSettings,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  onLeaveSettings?: () => void;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.agentLauncherService ?? null;
  const [items, setItems] = useState<TerminalAgentListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showMissing, setShowMissing] = useState(false);

  const refresh = useCallback(async () => {
    if (!service?.listTerminalAgents) return;
    try {
      setItems(sortTerminalAgents(await service.listTerminalAgents()));
      setError(null);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [service]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!service?.listTerminalAgents || !service.prepareTerminalAgentLaunch) return null;
  const local = isLocalAuthoringTarget(workspaceIdentity ? { workspaceIdentity } : {});

  const open = async (item: TerminalAgentListItem) => {
    setBusy(item.id);
    try {
      if (!workspacePath || !local) {
        throw new Error("Running another agent needs a local project. Open a project folder first.");
      }
      const prepared = await service.prepareTerminalAgentLaunch!({
        agentId: item.id,
        cwd: workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      const handled = requestAgentLaunchTerminal({
        launchId: prepared.launchId,
        title: prepared.title,
        cwd: prepared.cwd,
      });
      if (!handled) throw new Error("Open a project window to run an agent in its terminal.");
      toast(`Started ${prepared.title} in the terminal.`);
      onLeaveSettings?.();
    } catch (cause) {
      logger.warn("[terminal-agents] start failed", { agentId: item.id });
      toast(errorText(cause), { variant: "warning" });
    } finally {
      setBusy(null);
    }
  };

  const installed = (items ?? []).filter((item) => item.installed);
  const missing = (items ?? []).filter((item) => !item.installed);

  return (
    <SettingsSubsection
      title="Run in a terminal"
      description="Start a coding agent installed on this Mac in a terminal tab of this project. It uses its own sign-in and settings, exactly as if you typed its command; Orvlet passes it no model, key or option and changes none of its files."
    >
      <div className="space-y-2 p-3" data-testid="terminal-agents">
        {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
        {items && installed.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">None of the {items.length} known agents is installed on this Mac.</p>
        ) : null}
        <ul className="space-y-1">
          {installed.map((item) => (
            <li
              key={item.id}
              className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border px-3 py-2"
              data-testid={`terminal-agent-${item.id}`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <AgentProviderIcon agentId={item.id} className="text-foreground-subtle" />
                  <span className="text-ui-base font-medium text-foreground">{item.title}</span>
                  <Badge variant="secondary">Installed</Badge>
                </div>
                {item.path ? (
                  <p className="break-all font-mono text-ui-sm text-foreground-subtle select-text">{item.path}</p>
                ) : null}
              </div>
              <Button
                type="button"
                size="sm"
                disabled={busy !== null}
                onClick={() => void open(item)}
                data-testid={`terminal-agent-open-${item.id}`}
              >
                Open in terminal
              </Button>
            </li>
          ))}
        </ul>
        {missing.length > 0 ? (
          <div className="space-y-1">
            <Button type="button" size="sm" variant="ghost" onClick={() => setShowMissing((value) => !value)}>
              {showMissing ? "Hide agents that are not installed" : `Show ${missing.length} agents that are not installed`}
            </Button>
            {showMissing ? (
              <ul className="space-y-1">
                {missing.map((item) => (
                  <li key={item.id} className="text-ui-sm text-foreground-subtle" data-testid={`terminal-agent-${item.id}`}>
                    <span className="inline-flex items-center gap-1.5 align-middle">
                      <AgentProviderIcon agentId={item.id} className="size-3.5 text-foreground-subtle" />
                      <span className="text-foreground">{item.title}</span>
                    </span>{" "}
                    · <span className="font-mono">{item.command}</span> · Install:{" "}
                    <span className="break-all font-mono select-text">{item.installHint}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    </SettingsSubsection>
  );
}
