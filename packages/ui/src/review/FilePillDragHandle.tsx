// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Self-contained draggable file pill wired to native Finder drag through useNativeFileDrag
// (specs/forge-files-worktree-dx.md). Does not modify ChatComposer internals.
import type { ReactNode } from "react";
import { FileIcon, GripVerticalIcon } from "lucide-react";
import type { IPlatformService } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { useNativeFileDrag } from "./useNativeFileDrag.js";

export interface FilePillDragHandleProps {
  filePath: string;
  label?: string;
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  remoteSessionId?: string | null;
  platform?: Pick<IPlatformService, "startFileDrag"> | null;
  disabled?: boolean;
  onRefused?: (reason: string) => void;
  className?: string;
  children?: ReactNode;
}

export function FilePillDragHandle({
  filePath,
  label,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  platform,
  disabled = false,
  onRefused,
  className,
  children,
}: FilePillDragHandleProps) {
  const { canDrag, localPath, dragProps } = useNativeFileDrag({
    filePath,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    platform,
    disabled,
    onRefused,
  });
  const displayLabel = label ?? filePath.split(/[\\/]/u).pop() ?? filePath;

  return (
    <span
      {...dragProps}
      data-testid="file-pill-drag-handle"
      data-native-drag-ready={canDrag ? "true" : "false"}
      data-native-drag-path={localPath ?? ""}
      title={canDrag ? `Drag ${displayLabel} to Finder` : displayLabel}
      className={cn(
        "inline-flex max-w-60 items-center gap-1.5 rounded-lg border border-border bg-surface px-2 py-1 text-ui-sm text-foreground",
        canDrag ? "cursor-grab hover:bg-surface-hover active:cursor-grabbing" : "cursor-default",
        className,
      )}
    >
      {canDrag ? (
        <GripVerticalIcon className="size-3 shrink-0 text-foreground-subtlest" aria-hidden="true" />
      ) : (
        <FileIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
      )}
      {children ?? <span className="min-w-0 truncate">{displayLabel}</span>}
    </span>
  );
}
