// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// PR checks list with failed GitHub Actions log viewer and confirmed failed-jobs rerun (specs/github.md).
import { useRef, useState } from "react";
import type { GitHubCheck } from "@orvlet/shared";
import {
  CheckCircle2Icon,
  CircleSlashIcon,
  ClockIcon,
  FileTextIcon,
  LoaderIcon,
  RotateCcwIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

const CHECK_ICON = {
  pass: CheckCircle2Icon,
  fail: XCircleIcon,
  pending: ClockIcon,
  skipping: CircleSlashIcon,
  cancel: CircleSlashIcon,
} as const;

const CHECK_TONE = {
  pass: "text-success",
  fail: "text-destructive",
  pending: "text-warning",
  skipping: "text-foreground-subtle",
  cancel: "text-foreground-subtle",
} as const;

export function actionsRunIdFromCheckLink(link: string | null | undefined): string | null {
  const match = link ? /\/actions\/runs\/(\d{1,20})(?:[/?#]|$)/u.exec(link) : null;
  return match?.[1] ?? null;
}

export function PullRequestChecksList({
  workspacePath,
  workspaceIdentity,
  checks,
  summaryText,
  pullRequestOpen,
  failingCount,
  fixingChecks,
  onFixChecks,
  onChanged,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  checks: readonly GitHubCheck[];
  summaryText: string;
  pullRequestOpen: boolean;
  failingCount: number;
  fixingChecks: boolean;
  onFixChecks: () => void;
  onChanged: () => void;
}) {
  const { gitService } = useServices();
  const confirm = useConfirmDialog();
  const scope = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
  const [rerunningRunId, setRerunningRunId] = useState<string | null>(null);
  const [rerunError, setRerunError] = useState<string | null>(null);
  const [logDialog, setLogDialog] = useState<{
    runId: string;
    title: string;
    loading: boolean;
    log: string | null;
    error: string | null;
  } | null>(null);
  const logRequestGenRef = useRef(0);

  const openFailedLog = async (check: GitHubCheck, runId: string) => {
    const label = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
    const generation = ++logRequestGenRef.current;
    setLogDialog({ runId, title: label, loading: true, log: null, error: null });
    if (typeof gitService.getFailedWorkflowRunLog !== "function") {
      setLogDialog({ runId, title: label, loading: false, log: null, error: "Failed-run logs are unavailable in this host." });
      return;
    }
    try {
      const result = await gitService.getFailedWorkflowRunLog({ ...scope, runId });
      if (generation !== logRequestGenRef.current) return;
      if (!result.ok) {
        setLogDialog({ runId, title: label, loading: false, log: null, error: result.error.message });
        return;
      }
      setLogDialog({ runId, title: label, loading: false, log: result.value, error: null });
    } catch (error) {
      if (generation !== logRequestGenRef.current) return;
      setLogDialog({ runId, title: label, loading: false, log: null, error: getErrorMessage(error) });
    }
  };

  const rerunFailedJobs = async (check: GitHubCheck, runId: string) => {
    const label = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
    setRerunError(null);
    const confirmed = await confirm({
      testId: "git-pr-check-rerun-confirm",
      title: "Rerun failed jobs?",
      description: `Re-run failed jobs for ${label} (GitHub Actions run #${runId})?`,
      confirmLabel: "Rerun failed jobs",
    });
    if (!confirmed) return;
    if (typeof gitService.rerunWorkflowRun !== "function") {
      setRerunError("Workflow rerun is unavailable in this host.");
      return;
    }
    setRerunningRunId(runId);
    try {
      const result = await gitService.rerunWorkflowRun({ ...scope, runId, failedOnly: true });
      if (!result.ok) {
        setRerunError(result.error.message);
        toast(result.error.message, { variant: "warning" });
        return;
      }
      toast(`Started rerun of failed jobs for workflow run #${runId}.`);
      onChanged();
    } catch (error) {
      const message = getErrorMessage(error);
      setRerunError(message);
      toast(message, { variant: "warning" });
    } finally {
      setRerunningRunId(null);
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <p className="text-ui-sm text-foreground-subtle">Checks: {summaryText}</p>
        {pullRequestOpen && failingCount > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ml-auto"
            disabled={fixingChecks}
            onClick={onFixChecks}
            data-testid="git-pr-fix-checks"
          >
            {fixingChecks ? <LoaderIcon className="animate-spin" /> : <WrenchIcon />}
            Fix in Checks
          </Button>
        ) : null}
      </div>
      {rerunError ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="git-pr-check-rerun-error">
          {rerunError}
        </p>
      ) : null}
      <ul className="flex flex-col gap-0.5">
        {checks.map((check, index) => {
          const Icon = CHECK_ICON[check.state];
          const runId = check.state === "fail" ? actionsRunIdFromCheckLink(check.link) : null;
          return (
            <li key={`${check.name}-${index}`} className="flex flex-wrap items-center gap-1.5 text-ui-base">
              <Icon className={cn("size-3.5 shrink-0", CHECK_TONE[check.state])} />
              <span className="min-w-0 flex-1 truncate">
                {check.workflow ? `${check.workflow} / ` : ""}
                {check.name}
              </span>
              {runId ? (
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid={`git-pr-check-log-${runId}`}
                    onClick={() => void openFailedLog(check, runId)}
                  >
                    <FileTextIcon className="size-3" />
                    View failed log
                  </Button>
                  {pullRequestOpen ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={rerunningRunId !== null}
                      data-testid={`git-pr-check-rerun-${runId}`}
                      onClick={() => void rerunFailedJobs(check, runId)}
                    >
                      {rerunningRunId === runId ? <LoaderIcon className="size-3 animate-spin" /> : <RotateCcwIcon className="size-3" />}
                      Rerun failed jobs
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {check.link ? (
                <a href={check.link} target="_blank" rel="noreferrer" className="text-ui-sm text-foreground-subtle hover:underline">
                  Details
                </a>
              ) : null}
            </li>
          );
        })}
      </ul>
      <Dialog
        open={logDialog !== null}
        onOpenChange={(next) => {
          if (!next) {
            logRequestGenRef.current += 1;
            setLogDialog(null);
          }
        }}
      >
        <DialogContent className="max-h-[85vh] max-w-3xl gap-3" data-testid="git-pr-check-log-dialog">
          <DialogHeader>
            <DialogTitle>Failed job log · {logDialog?.title ?? ""}</DialogTitle>
            <DialogDescription>GitHub Actions workflow run #{logDialog?.runId ?? ""}</DialogDescription>
          </DialogHeader>
          {logDialog?.loading ? (
            <p role="status" className="flex items-center gap-1.5 text-ui-sm text-foreground-subtle">
              <LoaderIcon className="size-3.5 animate-spin" />
              Reading failed job log…
            </p>
          ) : logDialog?.error ? (
            <p role="alert" className="text-ui-sm text-destructive" data-testid="git-pr-check-log-error">
              {logDialog.error}
            </p>
          ) : (
            <pre
              data-testid="git-pr-check-log-content"
              className="max-h-[56vh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-surface p-3 font-mono text-ui-xs text-foreground"
            >
              {logDialog?.log?.trim() ? logDialog.log : "No failed job log output was returned for this run."}
            </pre>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                logRequestGenRef.current += 1;
                setLogDialog(null);
              }}
            >
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
