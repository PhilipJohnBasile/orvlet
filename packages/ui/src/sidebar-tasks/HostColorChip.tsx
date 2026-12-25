// Remote host color chip (specs/sidebar-organization.md, "Task icons and host colors"). Keyed by
// the remote workspace identity; a project without one never has a host color.
import type { OrvletTaskGroupColor } from "@orvlet/services";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { resolveHostColorKey, useTaskDecorationsStore } from "@/sidebar-tasks/taskDecorations.js";
import { TASK_GROUP_COLOR_CLASS } from "@/workspace-grouped-tasks/types.js";

/** A remote host's color chip; never shown for a project without a workspace identity. */
export function HostColorChip({
  workspaceIdentity,
  hostLabel,
  className,
}: {
  workspaceIdentity?: string;
  hostLabel: string;
  className?: string;
}) {
  const { intl } = useOrvletIntl();
  const hostKey = resolveHostColorKey(workspaceIdentity);
  const color = useTaskDecorationsStore((state) => (hostKey ? state.hostColors[hostKey] : undefined)) as
    | OrvletTaskGroupColor
    | undefined;
  if (!color) return null;
  return (
    <span
      role="img"
      data-host-color={color}
      aria-label={intl.formatMessage({ id: "workspaceSidebar.hostColorChip" }, { host: hostLabel })}
      className={cn("size-2 shrink-0 rounded-full", TASK_GROUP_COLOR_CLASS[color], className)}
    />
  );
}
