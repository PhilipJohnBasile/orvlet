// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { Activity, CircleCheck, CirclePause, CircleX, Clock, MessageCircle } from "lucide-react";
import { Button } from "../components/ui/button.js";
import { Empty } from "../components/ui/empty.js";
import type {
  ServerWorkflowWorkbenchProps,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowWorkbenchSnapshot,
} from "./workbenchTypes.js";

const runStatuses = {
  running: { label: "Running", icon: Activity, tone: "text-warning" },
  sleeping: { label: "Sleeping", icon: Clock, tone: "text-foreground-subtle" },
  waiting_signal: { label: "Waiting for signal", icon: CirclePause, tone: "text-interaction-confirmation-foreground" },
  waiting_question: { label: "Waiting for answer", icon: MessageCircle, tone: "text-interaction-confirmation-foreground" },
  completed: { label: "Completed", icon: CircleCheck, tone: "text-success" },
  failed: { label: "Failed", icon: CircleX, tone: "text-destructive" },
  cancelled: { label: "Cancelled", icon: CircleX, tone: "text-foreground-subtle" },
} satisfies Record<WorkflowRun["status"], { label: string; icon: typeof Activity; tone: string }>;

export function WorkflowStatus({ status }: { status: WorkflowRun["status"] }) {
  const { label, icon: Icon, tone } = runStatuses[status];
  return (
    <span className={`inline-flex items-center gap-1.5 text-ui-sm ${tone}`}>
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />{label}
    </span>
  );
}

function UtcTime({ timestamp }: { timestamp: number }) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return <>Time unavailable</>;
  const utc = date.toISOString();
  return <time dateTime={utc}>{utc.replace("T", " ").replace("Z", " UTC")}</time>;
}

export function WorkflowTimeline({ run, detail }: { run: WorkflowRun; detail?: WorkflowRunDetail | undefined }) {
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <h3 className="break-words font-medium">{run.workflow} · Version {run.version}</h3>
        <p className="break-all font-mono text-ui-sm text-foreground-subtle">{run.id}</p>
        <WorkflowStatus status={run.status} />
        {run.status === "sleeping" && run.wakeAt !== undefined && (
          <p className="text-ui-sm text-foreground-subtle">Sleep until <UtcTime timestamp={run.wakeAt} /></p>
        )}
        {run.status === "waiting_signal" && <p className="break-words">Channel · {run.channel}</p>}
      </div>
      {detail && detail.steps.length > 0 && (
        <ol aria-label="Run steps" className="space-y-2 border-l border-workflow-rule pl-3">
          {detail.steps.map((step) => (
            <li key={step.id} className="space-y-1 break-words">
              <p>{step.title}</p>
              <WorkflowStatus status={step.status} />
              {step.status === "sleeping" && step.wakeAt !== undefined && (
                <p className="text-ui-sm text-foreground-subtle">Sleep until <UtcTime timestamp={step.wakeAt} /></p>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function WorkflowSignalBuffer({ signals }: Pick<WorkflowWorkbenchSnapshot, "signals">) {
  const pending = signals.filter((signal) => !signal.delivered);
  return pending.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No buffered signals</p> : (
    <ol aria-label="Buffered signals" className="space-y-2">
      {pending.map((signal) => (
        <li key={JSON.stringify([signal.channel, signal.signalKey])} className="break-words">
          <p>{signal.channel} · {signal.signalKey}</p>
          <p className="text-ui-sm text-foreground-subtle">Expires <UtcTime timestamp={signal.expiresAt} /></p>
        </li>
      ))}
    </ol>
  );
}

function canOpenPullRequest(value: string) {
  const url = URL.parse(value);
  return url?.protocol === "https:" || url?.protocol === "http:";
}

export function WorkflowRunDetails({
  detail,
  onOpenPullRequest,
}: {
  detail?: WorkflowRunDetail | undefined;
  onOpenPullRequest: ServerWorkflowWorkbenchProps["onOpenPullRequest"];
}) {
  return (
    <aside className="min-w-0 divide-y divide-border">
      <section aria-label="Subagent transcript" className="p-4">
        <h2 className="text-ui-lg font-semibold">Subagent transcript</h2>
        {detail && detail.transcript.length > 0 ? (
          <ol className="mt-2 divide-y divide-border">
            {detail.transcript.map((entry) => (
              <li key={entry.id} className="space-y-1 break-words py-2">
                <p className="font-medium">{entry.subagent}</p>
                <p className="whitespace-pre-wrap">{entry.text}</p>
              </li>
            ))}
          </ol>
        ) : <Empty title="No transcript available" />}
      </section>
      <section aria-label="Linked pull requests" className="p-4">
        <h2 className="text-ui-lg font-semibold">Linked pull requests</h2>
        {detail && detail.pullRequests.length > 0 ? (
          <ul className="mt-2 space-y-2">
            {detail.pullRequests.map((pr) => (
              <li key={pr.url} className="space-y-1 break-words">
                {onOpenPullRequest && canOpenPullRequest(pr.url) ? (
                  <Button
                    type="button"
                    variant="link"
                    className="h-auto max-w-full whitespace-normal p-0 text-left"
                    onClick={() => onOpenPullRequest({ workspaceKey: detail.workspaceKey, runId: detail.runId, url: pr.url })}
                  >
                    {pr.title}
                  </Button>
                ) : <p className="font-medium">{pr.title}</p>}
                <p className="break-all text-ui-sm text-foreground-subtle">{pr.url}</p>
                {pr.status && <p className="text-ui-sm text-foreground-subtle">{pr.status}</p>}
              </li>
            ))}
          </ul>
        ) : <Empty title="No linked pull requests" />}
      </section>
    </aside>
  );
}
