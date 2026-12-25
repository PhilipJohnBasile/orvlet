// Reads a walkthrough from the Host that owns the task's workspace (specs/task-walkthrough.md) and
// offers Markdown copy/export. Keeps only the last result in memory; nothing is retried on its own.
import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskWalkthrough, TaskWalkthroughScope } from "@orvlet/shared";
import type { IWalkthroughService } from "@orvlet/services";
import { ClipboardCopyIcon, DownloadIcon, RefreshCwIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { walkthroughFileName, walkthroughToMarkdown } from "@/walkthrough/walkthroughText.js";

export interface WalkthroughTarget {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface TaskWalkthroughState {
  walkthrough: TaskWalkthrough | null;
  error: string | null;
  loading: boolean;
  refresh(): void;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

/** `reloadKey` changes (for example a finished turn's id) trigger a new read. */
export function useTaskWalkthrough(
  service: IWalkthroughService | null | undefined,
  target: WalkthroughTarget | null,
  scope: TaskWalkthroughScope,
  reloadKey = "",
): TaskWalkthroughState {
  const [state, setState] = useState<{ walkthrough: TaskWalkthrough | null; error: string | null; loading: boolean }>({
    walkthrough: null,
    error: null,
    loading: false,
  });
  const seq = useRef(0);
  const taskId = target?.taskId ?? "";
  const workspacePath = target?.workspacePath ?? "";
  const workspaceIdentity = target?.workspaceIdentity?.trim() || undefined;
  const load = useCallback(() => {
    if (!taskId || !workspacePath) return;
    if (!service) {
      setState({ walkthrough: null, error: "This host does not support walkthroughs.", loading: false });
      return;
    }
    const current = ++seq.current;
    setState((previous) => ({ ...previous, loading: true, error: null }));
    service
      .getWalkthrough({ taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), scope })
      .then(
        (walkthrough) => {
          if (current === seq.current) setState({ walkthrough, error: null, loading: false });
        },
        (error: unknown) => {
          if (current !== seq.current) return;
          logger.warn("[walkthrough] reading the walkthrough failed", { taskId, scope });
          setState({ walkthrough: null, error: errorText(error), loading: false });
        },
      );
  }, [scope, service, taskId, workspaceIdentity, workspacePath]);
  useEffect(() => {
    load();
  }, [load, reloadKey]);
  return { ...state, refresh: load };
}

export function WalkthroughActions({
  walkthrough,
  title,
  workspacePath,
  loading,
  onRefresh,
}: {
  walkthrough: TaskWalkthrough | null;
  title: string;
  workspacePath: string;
  loading: boolean;
  onRefresh: () => void;
}) {
  const platform = usePlatform();
  const markdown = () =>
    walkthrough ? walkthroughToMarkdown(walkthrough, { title, workspacePath, exportedAt: new Date() }) : "";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(markdown());
      toast("Copied the walkthrough as Markdown.");
    } catch (error) {
      logger.warn("[walkthrough] copy failed", { error: errorText(error) });
      toast("The walkthrough could not be copied.", { variant: "warning" });
    }
  };
  const save = async () => {
    if (!platform.saveFile) return;
    try {
      const data = new TextEncoder().encode(markdown());
      const result = await platform.saveFile({
        data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
        suggestedName: walkthroughFileName(title, new Date()),
      });
      if (result.canceled) return;
      if (!result.success) throw new Error(result.error ?? "save failed");
      toast("Saved the walkthrough.");
    } catch (error) {
      logger.warn("[walkthrough] export failed", { error: errorText(error) });
      toast("The walkthrough could not be saved.", { variant: "warning" });
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={onRefresh} data-testid="task-walkthrough-refresh">
        <RefreshCwIcon className={loading ? "animate-spin" : undefined} />
        Refresh
      </Button>
      <Button type="button" variant="ghost" size="sm" disabled={!walkthrough} onClick={() => void copy()} data-testid="task-walkthrough-copy">
        <ClipboardCopyIcon />
        Copy as Markdown
      </Button>
      {platform.saveFile ? (
        <Button type="button" variant="ghost" size="sm" disabled={!walkthrough} onClick={() => void save()} data-testid="task-walkthrough-export">
          <DownloadIcon />
          Export Markdown…
        </Button>
      ) : null}
    </div>
  );
}
