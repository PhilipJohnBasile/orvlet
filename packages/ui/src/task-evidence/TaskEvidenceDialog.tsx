// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Task evidence (specs/evidence-graph.md): whether the task's declared checks have complete
// receipts for the workspace's current revision, and every node of the derived evidence graph with
// its authority. Model assertions and source metadata are shown, never counted as evidence. The
// view is read-only and authorizes nothing.
import { useEffect } from "react";
import { Loader2Icon, RefreshCwIcon } from "lucide-react";
import { describeReadinessBlocker, type TaskEvidenceNodeView } from "@orvlet/shared/evidence-graph-projection";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useTaskEvidence } from "@/task-evidence/useTaskEvidence.js";

const AUTHORITY_LABEL: Record<TaskEvidenceNodeView["authority"], string> = {
  deterministic_receipt: "Receipt",
  verified_source_object: "Source metadata",
  model_assertion: "Model assertion",
};

const short = (sha: string | null) => (sha ? sha.slice(0, 12) : "none");

export function TaskEvidenceDialog({
  taskId,
  workspacePath,
  workspaceIdentity,
  onClose,
}: {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  onClose: () => void;
}) {
  const services = useWorkspaceServices(workspacePath, undefined, workspaceIdentity);
  const evidence = useTaskEvidence(services.evidenceGraphService, { taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
  const { refresh } = evidence;
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const result = evidence.result;
  const groups: { title: string; nodes: TaskEvidenceNodeView[] }[] = result
    ? [
        { title: "Receipts", nodes: result.nodes.filter((node) => node.authority === "deterministic_receipt") },
        { title: "Source metadata", nodes: result.nodes.filter((node) => node.authority === "verified_source_object") },
        { title: "Model assertions (not evidence)", nodes: result.nodes.filter((node) => node.authority === "model_assertion") },
      ]
    : [];
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-auto" data-testid="task-evidence-dialog">
        <DialogHeader>
          <DialogTitle>Task evidence</DialogTitle>
          <DialogDescription>
            Whether this task's declared checks have complete receipts for the project's current revision. Built from the task's recorded
            checks, the project's Git state and its memory; memory and model output are assertions, not evidence.
          </DialogDescription>
        </DialogHeader>
        {evidence.loading && !result ? <p className="text-ui-sm text-foreground-subtle">Reading the task's evidence…</p> : null}
        {evidence.error ? (
          <p className="text-ui-sm text-destructive" role="alert">
            {evidence.error}
          </p>
        ) : null}
        {result ? (
          <div className="flex flex-col gap-4 text-ui-sm">
            <section className="rounded-xl border border-border bg-card px-4 py-3" data-testid="task-evidence-readiness" data-ready={result.readiness.ready ? "true" : "false"}>
              <p className="font-medium text-foreground">
                {result.readiness.ready ? "Ready: every declared check has a complete receipt for the current revision." : "Not ready"}
              </p>
              <p className="text-foreground-subtle">
                Current revision {short(result.currentRevision)}
                {result.dirty ? " with uncommitted changes" : ""}. Declared checks: {result.requiredChecks.length > 0 ? result.requiredChecks.join(", ") : "none"}.
              </p>
              {result.readiness.blockers.length > 0 ? (
                <ul className="mt-2 list-disc pl-5" data-testid="task-evidence-blockers">
                  {result.readiness.blockers.map((blocker, index) => (
                    <li key={`${blocker.code}:${blocker.nodeId ?? index}`} data-code={blocker.code}>
                      {blocker.check === "*" ? "" : `${blocker.check}: `}
                      {describeReadinessBlocker(blocker.code)}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="mt-2 text-ui-xs text-foreground-subtle">This view never approves tools or changes what the task may do.</p>
            </section>
            {groups.map((group) => (
              <section key={group.title} data-testid={`task-evidence-group-${group.nodes[0]?.authority ?? group.title}`}>
                <h3 className="mb-1 font-medium text-foreground">
                  {group.title} ({group.nodes.length})
                </h3>
                {group.nodes.length === 0 ? <p className="text-foreground-subtle">None.</p> : null}
                <ul className="flex flex-col gap-1">
                  {group.nodes.map((node) => (
                    <li key={node.id} className="rounded-md border border-border px-3 py-2" data-node-kind={node.kind} data-authority={node.authority} data-superseded={node.supersededBy ? "true" : "false"}>
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="text-foreground">{node.label}</span>
                        <span className="text-ui-xs text-foreground-subtle">
                          {AUTHORITY_LABEL[node.authority]} · {new Date(node.observedAt).toLocaleString()}
                        </span>
                      </div>
                      {node.kind === "validation" ? (
                        <p className="text-ui-xs text-foreground-subtle">
                          Revision {short(node.revision)} · executed {short(node.executedSha)} · trusted {short(node.trustedValidatedSha)} · log{" "}
                          {node.logHash ? node.logHash.slice(0, 19) : "none"}
                          {node.supersededBy ? " · superseded by a later receipt" : ""}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {result.foreignReceipts > 0 ? (
              <p className="text-ui-xs text-foreground-subtle">{result.foreignReceipts} receipt(s) of another project identity were left out.</p>
            ) : null}
            {result.unavailable.length > 0 ? (
              <ul className="list-disc pl-5 text-ui-xs text-foreground-subtle">
                {result.unavailable.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" disabled={evidence.loading} onClick={() => void refresh()} data-testid="task-evidence-refresh">
            {evidence.loading ? <Loader2Icon className="animate-spin" /> : <RefreshCwIcon />}
            Refresh
          </Button>
          <Button type="button" size="sm" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
