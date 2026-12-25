// The collapsed Scratch section of a task's Deliverables (specs/task-scratch.md): the agent's notes,
// intermediate data and throwaway scripts. They are not outputs; Promote copies one into the project,
// where it is an ordinary file that opens as an artifact.
import { useCallback, useEffect, useState } from "react";
import type { ITaskOutputService, TaskScratchListing } from "@orvlet/services";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

export function TaskScratchSection({
  service,
  workspaceKey,
  workspacePath,
  taskId,
  readOnly,
}: {
  service: Pick<ITaskOutputService, "listTaskScratch" | "promoteTaskScratchFile">;
  workspaceKey: string;
  workspacePath: string;
  taskId: string;
  readOnly: boolean;
}) {
  const opener = useArtifactOpener();
  const [listing, setListing] = useState<TaskScratchListing | null>(null);
  const [promoting, setPromoting] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!service.listTaskScratch) return;
    try {
      setListing(await service.listTaskScratch({ workspaceKey, taskId }));
    } catch (error) {
      logger.warn("[task-scratch] could not list the scratch folder", error);
      setListing(null);
    }
  }, [service, taskId, workspaceKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const promote = useCallback(
    async (file: string) => {
      if (!service.promoteTaskScratchFile) return;
      setPromoting(file);
      try {
        const result = await service.promoteTaskScratchFile({ workspaceKey, taskId, workspacePath, file });
        const absolute = `${workspacePath.replace(/\/+$/u, "")}/${result.path}`;
        toast(
          `Promoted to ${result.path}`,
          opener?.available
            ? { actionLabel: "Open", onAction: () => opener.open({ kind: "file", path: absolute, title: result.path }, { taskId }) }
            : {},
        );
      } catch (error) {
        toast(error instanceof Error ? error.message : "Could not promote the file", { variant: "warning" });
      } finally {
        setPromoting(null);
      }
    },
    [opener, service, taskId, workspaceKey, workspacePath],
  );

  if (!listing || listing.files.length === 0) return null;
  return (
    <details className="rounded-md border border-border p-2" data-testid="task-scratch-section">
      <summary className="cursor-pointer text-ui-xs font-medium text-foreground-subtle">
        Scratch ({listing.files.length} {listing.files.length === 1 ? "file" : "files"}) · not deliverables
      </summary>
      <ul className="mt-2 flex flex-col gap-1" aria-label="Scratch files">
        {listing.files.map((file) => (
          <li key={file.path} className="flex min-w-0 items-center gap-2" data-testid="task-scratch-file">
            <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground">{file.path}</span>
            <span className="shrink-0 text-ui-xs text-foreground-subtlest">{formatSize(file.size)}</span>
            {readOnly ? null : (
              <Button
                size="xs"
                variant="outline"
                disabled={promoting !== null}
                data-testid="task-scratch-promote"
                onClick={() => void promote(file.path)}
              >
                Promote
              </Button>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
