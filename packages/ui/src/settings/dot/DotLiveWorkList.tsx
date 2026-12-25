import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  BackgroundWorkSummary,
  CommandAck,
  CommandEnvelope,
  RunningSubagentSummary,
  WorkflowRunState,
} from "@orvlet/shared/orvlet-protocol-v4";
import { SUBAGENT_MESSAGE_MAX_CHARS } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { isLiveAgentManagerStatus } from "@/agent-manager/agentManagerModel.js";
import { agentManagerStopEnvelope } from "@/agent-manager/agentManagerCommands.js";
import { logger } from "@/logger.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import {
  readSubagentMessageAck,
  validateSubagentMessage,
} from "@/app-shell/subagentRosterModel.js";
import type { DotWorkReport } from "./dotWorkReports.js";
import { dotLiveWorkItems } from "./dotLiveWorkModel.js";
import {
  isStaleOwnerAck,
  accepted,
  describeStatus,
  liveWorkCommand,
  liveWorkControlsAvailable,
  STALE_LIVE_CONTROL_MESSAGE,
} from "./dotLiveWorkCommands.js";

const EMPTY_WORKS: readonly BackgroundWorkSummary[] = [];
const EMPTY_SUBAGENTS: readonly RunningSubagentSummary[] = [];
const EMPTY_WORKFLOW_RUNS: readonly WorkflowRunState[] = [];

function DotLiveWorkReport({ report }: { report: DotWorkReport }) {
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: report.entry.workspacePath,
      ...(report.entry.workspaceIdentity?.trim()
        ? { workspaceIdentity: report.entry.workspaceIdentity }
        : {}),
    }),
    [report.entry.workspaceIdentity, report.entry.workspacePath],
  );

  // Bot reports are filtered to this Local Host before this component mounts. Keep the owning
  // workspace identity and task session together on the existing V4 lease and command route.
  return (
    <V4PaneConversationProvider scope={scope}>
      <DotLiveWorkContents report={report} />
    </V4PaneConversationProvider>
  );
}

function DotLiveWorkContents({ report }: { report: DotWorkReport }) {
  const { layer, sendCommand } = useV4Conversation();
  const [lease, setLease] = useState<SessionLease | null>(null);
  const projection = useConversationProjection(lease);
  const snapshot = projection.snapshot;
  const works = snapshot?.backgroundWorks ?? EMPTY_WORKS;
  const runningSubagents = snapshot?.subagents?.running ?? EMPTY_SUBAGENTS;
  const workflowRuns = snapshot?.workflowRuns?.runs ?? EMPTY_WORKFLOW_RUNS;
  const activityItems = useMemo(
    () => dotLiveWorkItems({ backgroundWorks: works, runningSubagents, workflowRuns }),
    [runningSubagents, works, workflowRuns],
  );
  const workItems = activityItems.filter(
    (item) => item.kind === "command" || item.kind === "workflow",
  );
  const subagentItems = activityItems.filter((item) => item.kind === "agent" && item.agent);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [composing, setComposing] = useState<ReadonlySet<string>>(() => new Set());
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    const nextLease = layer.acquire(report.entry.taskId);
    setLease(nextLease);
    return () => nextLease.release();
  }, [layer, report.entry.taskId]);

  const begin = useCallback((key: string) => {
    setPending((current) => new Set(current).add(key));
    setFeedback((current) => ({ ...current, [key]: "" }));
  }, []);
  const finish = useCallback((key: string, text: string) => {
    setPending((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    setFeedback((current) => ({ ...current, [key]: text }));
  }, []);

  // Sends a live-work command bound to the rendered run. A stale ack means the control was for an
  // earlier run (its owner went away): say so and reload the projection from the current owner
  // instead of acting on it (specs/dots.md, "Owner fencing of live controls").
  const sendFenced = useCallback(
    async (key: string, envelope: CommandEnvelope, onAck: (ack: CommandAck) => void) => {
      begin(key);
      try {
        const ack = await sendCommand(envelope);
        // Type and ack status only: no task content (lifecycle diagnostics reach the app log).
        logger.lifecycle.info("[dots] live-work command answered", {
          event: "dots.live_work.command_ack",
          type: envelope.type,
          status: ack.status,
          reasonCode: ack.reasonCode ?? null,
        });
        if (!isStaleOwnerAck(ack)) return onAck(ack);
        finish(key, STALE_LIVE_CONTROL_MESSAGE);
        lease?.store.recoverFromStaleAuthority();
      } catch {
        logger.warn("[dots] live-work command failed", { type: envelope.type });
        finish(key, "The command could not be sent.");
      }
    },
    [begin, finish, lease, sendCommand],
  );

  const stopTask = useCallback(async () => {
    const envelope = agentManagerStopEnvelope(report.entry.taskId, snapshot);
    if (!envelope) return finish("task", "This task could not be stopped.");
    await sendFenced("task", envelope, (ack) =>
      finish("task", accepted(ack) ? "Stop requested." : "This task could not be stopped."),
    );
  }, [finish, report.entry.taskId, sendFenced, snapshot]);

  const retryProjection = useCallback(async () => {
    if (!lease) return;
    setRetrying(true);
    try {
      await lease.store.retry();
    } catch {
      logger.warn("[dots] live activity retry failed");
    } finally {
      setRetrying(false);
    }
  }, [lease]);

  const stopWork = useCallback(
    async (workId: string, key: string) => {
      if (!snapshot) return;
      const envelope = liveWorkCommand(
        { type: "cancelBackgroundWork", payload: { workId } },
        report.entry.taskId,
        snapshot,
      );
      await sendFenced(key, envelope, (ack) =>
        finish(
          key,
          accepted(ack)
            ? "Stop requested."
            : ack.message?.trim() || ack.reasonCode || "Stop was rejected.",
        ),
      );
    },
    [finish, report.entry.taskId, sendFenced, snapshot],
  );

  const redirectSubagent = useCallback(
    async (subagent: { childSessionId: string }) => {
      const key = `subagent:${subagent.childSessionId}`;
      const valid = validateSubagentMessage(drafts[key] ?? "");
      if (!valid.ok) {
        const reason =
          valid.reason === "empty" ? "Enter a direction first." : "That direction is too long.";
        return finish(key, reason);
      }
      if (!snapshot) return;
      const payload = { childSessionId: subagent.childSessionId, message: valid.text };
      const envelope = liveWorkCommand(
        { type: "messageSubagent", payload },
        report.entry.taskId,
        snapshot,
      );
      await sendFenced(key, envelope, (ack) => {
        const outcome = readSubagentMessageAck(ack);
        if (outcome.kind !== "delivered") {
          return finish(key, outcome.message?.trim() || "Direction was rejected.");
        }
        setDrafts((current) => ({ ...current, [key]: "" }));
        setComposing((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
        finish(key, "Direction sent.");
      });
    },
    [drafts, finish, report.entry.taskId, sendFenced, snapshot],
  );

  const toggleComposer = (key: string) => {
    setComposing((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  if (projection.status === "error") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2" role="alert">
        <p className="text-ui-sm text-destructive">
          Live activity could not be loaded. Existing task data may be out of date.
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={retrying || !lease}
          onClick={() => void retryProjection()}
        >
          {retrying ? "Retrying…" : "Retry"}
        </Button>
      </div>
    );
  }

  // Hidden while not live: after the owning agent process ends, the projection leaves "live".
  if (!liveWorkControlsAvailable({ status: projection.status, snapshot }) || !snapshot) {
    return (
      <p
        className="px-3 pb-2 text-ui-sm text-foreground-subtle"
        data-testid="settings-dot-live-loading"
      >
        {snapshot ? "Reconnecting live activity…" : "Loading live activity…"}
      </p>
    );
  }

  return (
    <div className="space-y-2 px-3 pb-3" data-testid={`settings-dot-live-${report.entry.taskId}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h5 className="text-ui-sm font-medium text-foreground-subtle">Live work</h5>
        {snapshot.control.canStop ? (
          <Button
            size="sm"
            variant="outline"
            disabled={pending.has("task")}
            data-testid="settings-dot-stop-task"
            onClick={() => void stopTask()}
          >
            Stop task
          </Button>
        ) : null}
      </div>
      {feedback.task ? (
        <p role="status" className="text-ui-sm text-foreground-subtle">
          {feedback.task}
        </p>
      ) : null}
      {activityItems.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">No live background work is available.</p>
      ) : (
        <ul className="space-y-2" aria-label={`Live work for ${report.entry.title}`}>
          {workItems.map((work) => {
            const key = `${work.kind}:${work.workId ?? work.workflow?.runId ?? work.key}`;
            const stopWorkId = work.stop?.kind === "work" ? work.stop.workId : undefined;
            return (
              <li
                key={key}
                className="flex flex-wrap items-center justify-between gap-2 text-ui-sm"
              >
                <span className="min-w-0 truncate text-foreground-subtle">
                  {work.kind === "command" ? "Command" : "Workflow"}:{" "}
                  {work.title || "Background work"}
                </span>
                {stopWorkId ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending.has(key)}
                    onClick={() => void stopWork(stopWorkId, key)}
                  >
                    Stop
                  </Button>
                ) : null}
                {feedback[key] ? (
                  <span role="status" className="text-foreground-subtlest">
                    {feedback[key]}
                  </span>
                ) : null}
              </li>
            );
          })}
          {subagentItems.map((item) => {
            const subagent = item.agent;
            if (!subagent) return null;
            const key = `subagent:${subagent.childSessionId}`;
            const stopWorkId = item.stop?.kind === "work" ? item.stop.workId : undefined;
            return (
              <li key={key} className="space-y-1 rounded-md border border-border p-2 text-ui-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-foreground-subtle">
                    Agent: {item.title || "Subagent"} · In progress
                  </span>
                  <div className="flex gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-expanded={composing.has(key)}
                      disabled={pending.has(key)}
                      onClick={() => toggleComposer(key)}
                    >
                      Redirect
                    </Button>
                    {stopWorkId ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={pending.has(key)}
                        onClick={() => void stopWork(stopWorkId, key)}
                      >
                        Stop
                      </Button>
                    ) : null}
                  </div>
                </div>
                {composing.has(key) ? (
                  <div className="space-y-1">
                    <Textarea
                      value={drafts[key] ?? ""}
                      maxLength={SUBAGENT_MESSAGE_MAX_CHARS}
                      aria-label={`Direction for ${item.title || "subagent"}`}
                      disabled={pending.has(key)}
                      onChange={(event) =>
                        setDrafts((current) => ({ ...current, [key]: event.target.value }))
                      }
                    />
                    <div className="flex justify-end gap-1">
                      <Button size="sm" variant="ghost" onClick={() => toggleComposer(key)}>
                        Cancel
                      </Button>
                      <Button
                        size="sm"
                        disabled={pending.has(key) || !drafts[key]?.trim()}
                        onClick={() =>
                          void redirectSubagent({ childSessionId: subagent.childSessionId })
                        }
                      >
                        Send direction
                      </Button>
                    </div>
                  </div>
                ) : null}
                {feedback[key] ? (
                  <p role="status" className="text-foreground-subtlest">
                    {feedback[key]}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {snapshot.control.canStop ? (
        <p role="status" className="text-ui-xs text-foreground-subtlest">
          Stop ends the task's current turn. Open the task above to redirect its next turn.
        </p>
      ) : null}
    </div>
  );
}

/** Live detail is leased only for recent, live local Bot tasks selected by the profile synopsis. */
export function DotLiveWorkList({ reports }: { reports: readonly DotWorkReport[] }) {
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const liveReports = reports.filter(
    ({ entry }) => !entry.remoteSessionId && isLiveAgentManagerStatus(entry.status),
  );
  if (liveReports.length === 0) return null;
  return (
    <div className="space-y-2" data-testid="settings-dot-live-work">
      <h5 className="text-ui-sm font-medium text-foreground-subtle">Manage live Bot tasks</h5>
      <ul className="space-y-1">
        {liveReports.map((report) => {
          const expanded = expandedKey === report.key;
          const subagentCount = report.entry.subagentsRunning;
          return (
            <li key={report.key} className="rounded-md border border-border p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-ui-sm font-medium text-foreground">
                    {report.entry.title}
                  </p>
                  <p className="text-ui-xs text-foreground-subtlest">
                    {report.projectLabel} · {describeStatus(report.entry.status)}
                    {report.entry.currentTool ? ` · ${report.entry.currentTool}` : ""}
                    {subagentCount > 0
                      ? ` · ${subagentCount} running ${subagentCount === 1 ? "agent" : "agents"}`
                      : ""}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  aria-expanded={expanded}
                  onClick={() =>
                    setExpandedKey((current) => (current === report.key ? null : report.key))
                  }
                >
                  {expanded ? "Hide live work" : "Manage live work"}
                </Button>
              </div>
              {expanded ? <DotLiveWorkReport report={report} /> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
