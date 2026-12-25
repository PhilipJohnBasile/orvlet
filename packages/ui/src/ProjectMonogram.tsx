// Deterministic project monogram badge with optional favicon fallback (Wave 11E #21).
import { memo, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import {
  deriveDeterministicMonogramColor,
  deriveMonogramText,
} from "@/lib/projectPrefs.js";
import { TASK_GROUP_COLOR_CLASS } from "@/workspace-grouped-tasks/types.js";

export interface ProjectMonogramProps {
  displayName: string;
  seedKey: string;
  faviconUrl?: string | null;
  className?: string;
}

function ProjectMonogramImpl({
  displayName,
  seedKey,
  faviconUrl,
  className,
}: ProjectMonogramProps) {
  const [faviconFailed, setFaviconFailed] = useState(false);

  if (faviconUrl && !faviconFailed) {
    return (
      <img
        src={faviconUrl}
        alt=""
        aria-hidden="true"
        data-testid="project-favicon"
        onError={() => setFaviconFailed(true)}
        className={cn("size-4 shrink-0 rounded-sm object-cover", className)}
      />
    );
  }

  const color = deriveDeterministicMonogramColor(seedKey || displayName);
  const palette = TASK_GROUP_COLOR_CLASS[color] ?? TASK_GROUP_COLOR_CLASS.gray;
  const text = deriveMonogramText(displayName);

  return (
    <span
      data-testid="project-monogram"
      data-monogram-color={color}
      aria-hidden="true"
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-md border border-border/80 text-ui-xs font-semibold leading-none",
        palette,
        className,
      )}
    >
      {text}
    </span>
  );
}

export const ProjectMonogram = memo(ProjectMonogramImpl);
