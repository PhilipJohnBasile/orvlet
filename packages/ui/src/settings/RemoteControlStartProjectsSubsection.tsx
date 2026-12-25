import { useMemo } from "react";
import {
  remoteStartTargetProblem,
  sameRemoteStartTarget,
  type RemoteControlStartProjectInput,
  type RemoteControlState,
  type RemoteStartTarget,
} from "@orvlet/shared";
import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { Button } from "@/components/ui/button.js";
import { remoteStartTargetOf } from "@/remote-control/remoteControlStart.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * Settings → Remote control → New tasks from paired devices (specs/remote-control.md, "The
 * allowlist"): the projects open in this window, each with a switch, plus allowed projects that are
 * not open here. The default is none.
 */
export function StartProjectsSubsection({
  state,
  busy,
  onSave,
}: {
  state: RemoteControlState;
  busy: boolean;
  onSave: (projects: RemoteControlStartProjectInput[]) => void;
}) {
  const projects = useAgentManagerProjects("No project");
  const allowed = state.startProjects ?? [];
  const open = useMemo(() => {
    const seen: RemoteStartTarget[] = [];
    const rows: Array<{ target: RemoteStartTarget; name: string; problem: string | null; hostLabel?: string }> = [];
    for (const project of projects) {
      if (project.isNoProject) continue;
      const target = remoteStartTargetOf(project);
      if (seen.some((existing) => sameRemoteStartTarget(existing, target))) continue;
      seen.push(target);
      rows.push({
        target,
        name: project.label,
        problem: remoteStartTargetProblem(target),
        ...(project.hostLabel ? { hostLabel: project.hostLabel } : {}),
      });
    }
    return rows;
  }, [projects]);
  const notOpen = allowed.filter((entry) => !open.some((row) => sameRemoteStartTarget(row.target, entry)));
  const inputs = (): RemoteControlStartProjectInput[] =>
    allowed.map(({ workspace, remote, name }) => ({ workspace, remote, name }));
  const toggle = (row: (typeof open)[number], checked: boolean) => {
    const rest = inputs().filter((entry) => !sameRemoteStartTarget(entry, row.target));
    const name = (row.hostLabel ? `${row.name} (${row.hostLabel})` : row.name).slice(0, 200) || "Project";
    onSave(checked ? [...rest, { ...row.target, name }] : rest);
  };

  return (
    <SettingsSubsection
      title="New tasks from paired devices"
      description="A paired device can start a task only in the projects you allow here, and the task always runs in Ask before changes: it asks before editing files or running commands. Nothing is allowed until you turn a project on. A remote project is allowed by its workspace identity, never by a folder path alone."
    >
      {open.length === 0 && notOpen.length === 0 ? (
        <p className="px-4 py-3 text-ui-base text-foreground-subtle">Open a project in this window to allow it.</p>
      ) : null}
      {open.map((row) => (
        <SwitchRow
          key={`${row.target.remote ? "remote" : "local"}:${row.target.workspace}`}
          label={row.hostLabel ? `${row.name} (${row.hostLabel})` : row.name}
          description={row.problem ?? (row.target.remote ? `Remote · ${row.target.workspace}` : row.target.workspace)}
          checked={allowed.some((entry) => sameRemoteStartTarget(entry, row.target))}
          disabled={busy || (row.problem !== null && !allowed.some((entry) => sameRemoteStartTarget(entry, row.target)))}
          testId={`settings-remote-control-start-${row.name}`}
          onChange={(checked) => toggle(row, checked)}
        />
      ))}
      {notOpen.map((entry) => (
        <SettingsRow
          key={entry.id}
          label={entry.name}
          description={`Not open in this window · ${entry.remote ? "Remote · " : ""}${entry.workspace}`}
          control={
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => onSave(inputs().filter((item) => !sameRemoteStartTarget(item, entry)))}
            >
              Remove
            </Button>
          }
        />
      ))}
    </SettingsSubsection>
  );
}

