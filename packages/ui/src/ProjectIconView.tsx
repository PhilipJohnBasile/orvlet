// Draws a project's chosen icon (specs/sidebar-organization.md, row 3039): an emoji, a coloured
// monogram of the display name's initials, or a small image.
import type { ProjectIconSetting } from "@orvlet/shared";
import type { OrvletTaskGroupColor } from "@orvlet/services";
import { cn } from "@/components/lib/utils.js";
import { deriveMonogramText } from "@/lib/projectPrefs.js";
import { TASK_GROUP_COLOR_CLASS } from "@/workspace-grouped-tasks/types.js";

export function ProjectIconView({
  icon,
  displayName,
  className,
}: {
  icon: ProjectIconSetting;
  displayName: string;
  className?: string;
}) {
  if (icon.kind === "emoji") {
    return (
      <span data-testid="project-icon" data-icon-kind="emoji" aria-hidden="true" className={cn("text-ui-base leading-none", className)}>
        {icon.value}
      </span>
    );
  }
  if (icon.kind === "image") {
    return (
      <img
        data-testid="project-icon"
        data-icon-kind="image"
        src={icon.dataUrl}
        alt=""
        className={cn("size-4 rounded-sm object-cover", className)}
      />
    );
  }
  const palette = TASK_GROUP_COLOR_CLASS[icon.color as OrvletTaskGroupColor] ?? TASK_GROUP_COLOR_CLASS.gray;
  return (
    <span
      data-testid="project-icon"
      data-icon-kind="monogram"
      data-icon-color={icon.color}
      aria-hidden="true"
      className={cn("flex size-4 items-center justify-center rounded-sm text-ui-sm font-semibold leading-none", palette, className)}
    >
      {icon.text ?? deriveMonogramText(displayName)}
    </span>
  );
}
