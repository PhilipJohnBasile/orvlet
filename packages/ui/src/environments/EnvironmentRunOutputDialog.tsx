// Window-level viewer for one environment run's live output, opened from toasts (worktree setup and
// cleanup, specs/worktrees.md). It shows the Host's run; it keeps no copy of run state.
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import type { EnvironmentRunSnapshot } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useEnvironmentRunOutput } from "@/environments/useProjectEnvironment.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

// Same escape-sequence pattern as the environment panel's output view.
const ANSI_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");

interface EnvironmentRunViewerState {
  target: { runId: string; title: string } | null;
  open: (runId: string, title: string) => void;
  close: () => void;
}

export const useEnvironmentRunViewerStore = create<EnvironmentRunViewerState>((set) => ({
  target: null,
  open: (runId, title) => set({ target: { runId, title } }),
  close: () => set({ target: null }),
}));

export function openEnvironmentRunOutput(runId: string, title: string): void {
  useEnvironmentRunViewerStore.getState().open(runId, title);
}

const STATUS_TEXT: Record<EnvironmentRunSnapshot["status"], string> = {
  running: "Running",
  succeeded: "Finished",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function EnvironmentRunOutputDialog() {
  const target = useEnvironmentRunViewerStore((state) => state.target);
  const close = useEnvironmentRunViewerStore((state) => state.close);
  const service = useOptionalBaseWorkspaceServices()?.environmentService ?? null;
  const runId = target?.runId ?? null;
  const output = useEnvironmentRunOutput(service, runId);
  const [run, setRun] = useState<EnvironmentRunSnapshot | null>(null);
  const containerRef = useRef<HTMLPreElement | null>(null);
  const text = useMemo(() => output.text.replace(ANSI_PATTERN, ""), [output.text]);

  useEffect(() => {
    setRun(null);
    if (!service || !runId) return;
    let disposed = false;
    const subscription = service.onDidChangeRun((next) => {
      if (next.runId === runId) setRun(next);
    });
    void service
      .listRuns()
      .then((runs) => {
        const found = runs.find((entry) => entry.runId === runId);
        if (!disposed && found) setRun((current) => current ?? found);
      })
      .catch(() => {});
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [runId, service]);

  useEffect(() => {
    const element = containerRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [text]);

  return (
    <Dialog open={target !== null} onOpenChange={(next) => !next && close()}>
      <DialogContent className="max-w-2xl gap-3" data-testid="environment-run-output-dialog">
        <DialogHeader>
          <DialogTitle>{target?.title ?? "Environment output"}</DialogTitle>
          <DialogDescription>
            {run
              ? `${STATUS_TEXT[run.status]}${run.exitCode !== null && run.status !== "running" ? ` (exit code ${String(run.exitCode)})` : ""} · ${run.cwd}`
              : "Output of a project environment script run by this window's Host."}
          </DialogDescription>
        </DialogHeader>
        <pre
          ref={containerRef}
          data-testid="environment-run-output-dialog-text"
          className="h-72 min-w-0 overflow-auto rounded-md border border-border bg-card px-2 py-1.5 font-mono text-ui-sm whitespace-pre-wrap break-all text-foreground"
        >
          {output.truncated ? "[Earlier output was dropped]\n" : ""}
          {text || "No output yet."}
        </pre>
        {run?.error ? <p className="text-ui-base text-warning">{run.error}</p> : null}
        <DialogFooter>
          {run?.status === "running" && service ? (
            <Button type="button" variant="outline" onClick={() => void service.cancelRun({ runId: run.runId })}>
              Cancel run
            </Button>
          ) : null}
          <Button type="button" variant="ghost" onClick={close}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
