// Dry run on a shell command approval (specs/command-dry-run.md): runs the command in an APFS clone
// of the project under the command sandbox and shows what it would change, before the user answers.
// Nothing is approved by a dry run and the project is not touched.
import { useEffect, useState } from "react";
import type { CommandDryRunResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { DiffViewer } from "@/components/ui/diff-viewer.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";

interface DryRunTarget {
  command: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

// Mounted only while a dry run is running, so the approval panel itself needs no workspace services.
function DryRunExecutor({ command, workspacePath, workspaceIdentity, onDone }: DryRunTarget & { onDone: (result: CommandDryRunResult) => void }) {
  const resolution = useWorkspaceServicesResolution(workspacePath, undefined, workspaceIdentity ?? null);
  const agent = resolution.services.orvletAgentService;
  const remoteSessionId = resolution.remoteSessionId;
  useEffect(() => {
    let active = true;
    agent
      .dryRunCommand({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        command,
      })
      .catch((cause: unknown): CommandDryRunResult => ({ ok: false, error: cause instanceof Error ? cause.message : String(cause) }))
      .then((result) => {
        if (active) onDone(result);
      });
    return () => {
      active = false;
    };
    // Runs once per mount; the panel remounts this component for each dry run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

export function CommandDryRunPanel({ command, workspacePath, workspaceIdentity }: DryRunTarget) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CommandDryRunResult | null>(null);

  const run = () => setRunning(true);
  const finish = (next: CommandDryRunResult) => {
    setResult(next);
    setRunning(false);
  };

  return (
    <div className="space-y-2" data-testid="permission-dry-run">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={running} onClick={run} data-testid="permission-dry-run-button">
          {running ? "Running in a copy…" : result ? "Dry run again" : "Dry run"}
        </Button>
        <span className="text-ui-sm text-foreground-subtle">
          Runs the command in a temporary copy of the project, in the sandbox with no network, and shows what it would change.
        </span>
      </div>
      {running ? (
        <DryRunExecutor
          command={command}
          workspacePath={workspacePath}
          {...(workspaceIdentity ? { workspaceIdentity } : {})}
          onDone={finish}
        />
      ) : null}
      {result && !result.ok ? (
        <p className="text-ui-sm text-foreground" data-testid="permission-dry-run-error">
          {result.error}
        </p>
      ) : null}
      {result && result.ok ? (
        <div className="space-y-2" data-testid="permission-dry-run-result">
          <p className="text-ui-sm text-foreground">
            {result.timedOut
              ? "The command timed out in the copy."
              : `Exit code ${result.exitCode ?? "unknown"}.`}{" "}
            {result.changes.length === 0
              ? "It changed no files."
              : `It would change ${result.changes.length}${result.truncated ? "+" : ""} file${result.changes.length === 1 ? "" : "s"}:`}
          </p>
          {result.changes.map((change) => (
            <div key={change.path} className="space-y-1" data-testid="permission-dry-run-change">
              <p className="font-mono text-ui-sm text-foreground">
                {change.status === "added" ? "Added" : change.status === "deleted" ? "Deleted" : "Changed"} {change.path}
                {change.binary ? " (binary)" : ""}
              </p>
              {change.patch ? (
                <div className="max-h-64 overflow-auto rounded-lg border border-border">
                  <DiffViewer patch={change.patch} />
                </div>
              ) : null}
            </div>
          ))}
          {result.stderr.trim() ? (
            <pre className="max-h-40 overflow-auto rounded-lg bg-surface p-2 font-mono text-ui-sm text-foreground-subtle">{result.stderr.trim()}</pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
