// The agent's working set in the file editor (specs/agent-working-set.md; ledger row 2704): every
// file the agent edited in this workspace, with Keep (mark reviewed) and Undo (revert that file's
// agent changes) inline. Decisions are stored by the working-set store and survive a relaunch.
import { useCallback, useEffect, useState } from "react";
import { CheckIcon, RotateCcwIcon, XIcon } from "lucide-react";
import type { ReadWorkspaceTextFileResult, WriteWorkspaceTextFileResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toEditorText } from "@/lib/fileEditor.js";
import { useAgentWorkingSetStore } from "./agentWorkingSet.js";

export interface AgentWorkingSetFileService {
  readWorkspaceTextFile(params: { workspaceRoot: string; path: string }): Promise<ReadWorkspaceTextFileResult>;
  writeWorkspaceTextFile(params: {
    workspaceRoot: string;
    path: string;
    content: string;
    expectedSha256: string;
  }): Promise<WriteWorkspaceTextFileResult>;
}

/** The file's own line ending, so an Undo writes the same bytes as the agent's version. */
function withLineEnding(text: string, source: string): string {
  return source.includes("\r\n") ? text.replace(/\r?\n/gu, "\r\n") : text;
}

export function AgentWorkingSetPanel({
  workspaceKey,
  workspaceRoot,
  fileService,
  openPath,
  reloadOpenFile,
}: {
  workspaceKey: string;
  workspaceRoot: string;
  fileService: AgentWorkingSetFileService;
  /** The file shown by this editor, when it is one of the working set. */
  openPath: string;
  reloadOpenFile?: () => Promise<unknown>;
}) {
  const hydrate = useAgentWorkingSetStore((state) => state.hydrate);
  const workspace = useAgentWorkingSetStore((state) => state.workspaces[workspaceKey]);
  const keep = useAgentWorkingSetStore((state) => state.keep);
  const markUndone = useAgentWorkingSetStore((state) => state.markUndone);
  const dismiss = useAgentWorkingSetStore((state) => state.dismiss);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ path: string; tone: "info" | "error"; text: string } | null>(null);

  useEffect(() => {
    hydrate(workspaceKey);
  }, [hydrate, workspaceKey]);

  const undo = useCallback(
    async (path: string, before: string, after: string) => {
      setBusy(path);
      setNotice(null);
      try {
        const read = await fileService.readWorkspaceTextFile({ workspaceRoot, path });
        if (read.status !== "ok") {
          setNotice({ path, tone: "error", text: read.message });
          return;
        }
        if (toEditorText(read.content) !== after) {
          setNotice({
            path,
            tone: "error",
            text: "This file changed after the agent edited it, so Undo would discard newer work. Open the file to review it instead.",
          });
          return;
        }
        const written = await fileService.writeWorkspaceTextFile({
          workspaceRoot,
          path,
          content: withLineEnding(before, read.content),
          expectedSha256: read.version.sha256,
        });
        if (written.status !== "saved") {
          setNotice({
            path,
            tone: "error",
            text: written.status === "conflict" ? "The file changed on disk; nothing was written." : written.message,
          });
          return;
        }
        markUndone(workspaceKey, path);
        if (path === openPath && reloadOpenFile) await reloadOpenFile();
        setNotice({ path, tone: "info", text: "Undid the agent's changes to this file." });
      } catch (error) {
        setNotice({ path, tone: "error", text: error instanceof Error ? error.message : String(error) });
      } finally {
        setBusy(null);
      }
    },
    [fileService, markUndone, openPath, reloadOpenFile, workspaceKey, workspaceRoot],
  );

  const files = workspace ? workspace.order.flatMap((path) => (workspace.files[path] ? [workspace.files[path]] : [])) : [];
  if (files.length === 0) return null;

  return (
    <section className="shrink-0 border-t border-border bg-surface px-3 py-2" aria-label="Agent working set" data-testid="agent-working-set">
      <div className="mb-1 flex min-w-0 items-baseline gap-2">
        <h3 className="text-ui-sm font-medium text-foreground">{`Working set (${files.length})`}</h3>
        <span className="min-w-0 truncate text-ui-sm text-foreground-subtle">Files the agent edited. Keep marks one reviewed; Undo reverts only that file.</span>
      </div>
      <ul className="space-y-1">
        {files.map((file) => {
          const decision = file.decision;
          const rowNotice = notice?.path === file.path ? notice : null;
          return (
            <li key={file.path} className="flex min-w-0 flex-wrap items-center gap-2 text-ui-sm" data-testid="agent-working-set-file" data-path={file.path} data-decision={decision ?? "pending"}>
              <span className="min-w-0 flex-1 truncate font-mono text-foreground" title={file.path}>
                {file.relativePath}
              </span>
              <span className={decision === "kept" ? "shrink-0 text-foreground" : "shrink-0 text-foreground-subtle"} data-testid="agent-working-set-status">
                {decision === "kept" ? "Kept" : decision === "undone" ? "Undone" : "Waiting for you"}
              </span>
              <Button
                type="button"
                size="sm"
                variant={decision === "kept" ? "secondary" : "outline"}
                disabled={busy === file.path}
                aria-pressed={decision === "kept"}
                onClick={() => keep(workspaceKey, file.path)}
                data-testid="agent-working-set-keep"
              >
                <CheckIcon />
                Keep
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy === file.path || decision === "undone"}
                onClick={() => void undo(file.path, file.before, file.after)}
                data-testid="agent-working-set-undo"
                title={decision === "undone" ? "This file's agent changes were already undone" : "Revert this file's agent changes"}
              >
                <RotateCcwIcon />
                Undo
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => dismiss(workspaceKey, file.path)}
                data-testid="agent-working-set-dismiss"
                title="Remove this file from the working set; the file is not changed"
              >
                <XIcon />
              </Button>
              {rowNotice ? (
                <p
                  className={rowNotice.tone === "error" ? "w-full text-ui-sm text-destructive" : "w-full text-ui-sm text-foreground-subtle"}
                  role={rowNotice.tone === "error" ? "alert" : "status"}
                  data-testid="agent-working-set-notice"
                >
                  {rowNotice.text}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
