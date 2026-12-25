// Environment section body of the Session info pane (specs/session-info-panel.md "Environment"):
// host, folder, Git branch and the desktop remote control setting.
import { GitBranchIcon } from "lucide-react";
import { parseRemoteWorkspaceIdentity, type GitRepositorySummary } from "@orvlet/shared";
import { Switch } from "@/components/ui/switch.js";
import type { SessionInfoSidePaneTab } from "@/lib/workspaceSidePane.js";
import { useRemoteControlToggle } from "@/remote-control/useRemoteControlToggle.js";
import { formatWorkspaceContextPath } from "@/WorkspaceHeaderSections/workspaceContextPathFormat.js";
import { SessionInfoRow } from "./SessionInfoSection.js";
import { isMacHost } from "./sessionInfoControls.js";
import { describeSessionHost, workspaceFolderName } from "./sessionInfoModel.js";

export function SessionInfoEnvironmentRows({
  tab,
  gitSummary,
  remoteHostLabel,
  homePath,
}: {
  tab: SessionInfoSidePaneTab;
  gitSummary?: GitRepositorySummary | null;
  remoteHostLabel?: string;
  homePath: string | undefined;
}) {
  const remoteKind = tab.workspaceIdentity ? (parseRemoteWorkspaceIdentity(tab.workspaceIdentity)?.kind ?? null) : null;
  const host = describeSessionHost({
    remoteKind,
    ...(remoteHostLabel ? { remoteHostLabel } : {}),
    isMac: isMacHost(),
  });
  const remoteControl = useRemoteControlToggle();
  const branchLabel = gitSummary?.isRepository
    ? gitSummary.headRefType === "detached"
      ? "Detached HEAD"
      : gitSummary.branchName?.trim() || null
    : null;
  return (
    <div className="flex flex-col">
      <SessionInfoRow label="Host">
        <span className="truncate" data-testid="session-info-host">{host.label}</span>
      </SessionInfoRow>
      <SessionInfoRow label="Folder" title={tab.workspacePath}>
        <span className="flex min-w-0 flex-col items-end">
          <span className="max-w-full truncate font-medium">{workspaceFolderName(tab.workspacePath)}</span>
          <span className="max-w-full truncate font-mono text-ui-xs text-foreground-subtle" data-testid="session-info-folder-path">
            {formatWorkspaceContextPath(tab.workspacePath, homePath)}
          </span>
        </span>
      </SessionInfoRow>
      {branchLabel ? (
        <SessionInfoRow label="Branch">
          <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtlest" />
          <span className="truncate font-mono" data-testid="session-info-branch">{branchLabel}</span>
        </SessionInfoRow>
      ) : null}
      {remoteControl.supported ? (
        <SessionInfoRow label="Remote control">
          {remoteControl.state?.running && remoteControl.state.url ? (
            <span className="truncate text-ui-xs text-foreground-subtle">On</span>
          ) : null}
          <Switch
            size="sm"
            aria-label="Remote control"
            data-testid="session-info-remote-control"
            checked={remoteControl.state?.config.enabled ?? false}
            disabled={
              !remoteControl.state || remoteControl.busy || (!remoteControl.state.config.enabled && !remoteControl.canEnable)
            }
            onCheckedChange={(checked) => remoteControl.setEnabled(checked)}
          />
        </SessionInfoRow>
      ) : null}
    </div>
  );
}
