import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { OrvletSessionEndedSubagent } from "@orvlet/shared";
import type { RunningSubagentSummary } from "@orvlet/shared/orvlet-protocol-v4";
import {
  BanIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  CircleDashedIcon,
  LoaderCircleIcon,
  PauseCircleIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import {
  readSubagentMessageAck,
  subagentRosterActions,
  subagentStopTargets,
  validateSubagentMessage,
  type SubagentRosterActions,
} from "@/app-shell/subagentRosterModel.js";
import { logger } from "@/logger.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { useSessionSubagents } from "@/hooks/useSessionSubagents.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type {
  OpenScopedSubagentSideTabRequest,
  SubagentDirectorySidePaneTab,
} from "@/lib/workspaceSidePane.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { V4PaneConversationProvider, useV4Conversation } from "@/v4/V4ConversationContext.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";

type DirectoryItem = RunningSubagentSummary | OrvletSessionEndedSubagent;

const EMPTY_RUNNING: readonly RunningSubagentSummary[] = [];

function buildSubagentDirectoryOpenRequest(
  tab: SubagentDirectorySidePaneTab,
  item: DirectoryItem,
): OpenScopedSubagentSideTabRequest {
  return {
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    rootSessionId: tab.rootSessionId,
    parentSessionId: tab.parentSessionId,
    childSessionId: item.childSessionId,
    subagentType: item.subagentType,
    title: item.title,
  };
}

function StatusIcon({ status }: { status: DirectoryItem["status"] }) {
  const className = "size-4 shrink-0";
  switch (status) {
    case "running":
      return <LoaderCircleIcon aria-hidden className={`${className} animate-spin`} />;
    case "waiting":
    case "blocked":
      return <PauseCircleIcon aria-hidden className={className} />;
    case "success":
      return <CheckCircle2Icon aria-hidden className={className} />;
    case "failed":
      return <CircleAlertIcon aria-hidden className={className} />;
    case "cancelled":
      return <BanIcon aria-hidden className={className} />;
    case "lost":
      return <CircleDashedIcon aria-hidden className={className} />;
  }
}

type RowOutcome = { ok: boolean; text: string };
type RowFeedback = { kind: "pending" } | { kind: "done"; text: string } | { kind: "error"; text: string };

const DirectoryRow = memo(function DirectoryRow({
  item,
  actions,
  onOpen,
  onSendMessage,
  onStop,
}: {
  item: DirectoryItem;
  /** Null when this pane lists a nested task's subagents: only the task's own runtime takes commands. */
  actions: SubagentRosterActions | null;
  onOpen: (item: DirectoryItem) => void;
  onSendMessage: (item: DirectoryItem, text: string) => Promise<RowOutcome>;
  onStop: (item: DirectoryItem, workId: string) => Promise<RowOutcome>;
}) {
  const { intl } = useOrvletIntl();
  const timestamp = "endedAt" in item ? item.endedAt : item.startedAt;
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState("");
  const [feedback, setFeedback] = useState<RowFeedback | null>(null);
  const steer = actions?.message !== "revive";
  const messageLabel = intl.formatMessage({ id: steer ? "subagentDirectory.message" : "subagentDirectory.revive" });
  const stopLabel = intl.formatMessage({ id: "subagentDirectory.stop" });
  const pending = feedback?.kind === "pending";
  const send = () => {
    const valid = validateSubagentMessage(draft);
    if (!valid.ok) {
      setFeedback({ kind: "error", text: intl.formatMessage({ id: `subagentDirectory.messageInvalid.${valid.reason}` }) });
      return;
    }
    setFeedback({ kind: "pending" });
    void onSendMessage(item, valid.text).then((outcome) => {
      setFeedback({ kind: outcome.ok ? "done" : "error", text: outcome.text });
      if (outcome.ok) {
        setDraft("");
        setComposing(false);
      }
    });
  };
  const stop = (workId: string) => {
    setFeedback({ kind: "pending" });
    void onStop(item, workId).then((outcome) =>
      setFeedback({ kind: outcome.ok ? "done" : "error", text: outcome.text }),
    );
  };
  return (
    <div className="rounded-lg px-1 py-0.5">
      <div className="flex min-w-0 items-start gap-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-start gap-3 rounded-lg px-2 py-2 text-left text-ui-base transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
          onClick={() => onOpen(item)}
        >
          <span className="mt-0.5 text-foreground-subtle">
            <StatusIcon status={item.status} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate font-medium text-foreground">{item.title}</span>
              <span className="shrink-0 text-ui-sm text-foreground-subtlest">
                {intl.formatMessage({ id: `subagentDirectory.status.${item.status}` })}
              </span>
            </span>
            {item.summary ? (
              <span className="mt-0.5 block truncate text-ui-sm text-foreground-subtle">{item.summary}</span>
            ) : null}
          </span>
          {timestamp ? (
            <span className="shrink-0 text-ui-sm text-foreground-subtlest">
              {formatTaskRelativeTime(timestamp, intl)}
            </span>
          ) : null}
        </button>
        {actions ? (
        <div className="flex shrink-0 items-center gap-1 pt-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={composing}
            aria-label={`${messageLabel}: ${item.title}`}
            onClick={() => setComposing((value) => !value)}
          >
            {messageLabel}
          </Button>
          {actions.stopWorkId ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              aria-label={`${stopLabel}: ${item.title}`}
              onClick={() => stop(actions.stopWorkId!)}
            >
              {stopLabel}
            </Button>
          ) : null}
        </div>
        ) : null}
      </div>
      {composing ? (
        <div className="mt-1 flex flex-col gap-2 px-2 pb-2">
          <Textarea
            value={draft}
            autoFocus
            aria-label={intl.formatMessage(
              { id: steer ? "subagentDirectory.messageLabel" : "subagentDirectory.reviveLabel" },
              { title: item.title },
            )}
            placeholder={intl.formatMessage({
              id: steer ? "subagentDirectory.messagePlaceholder" : "subagentDirectory.revivePlaceholder",
            })}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                send();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setComposing(false);
              }
            }}
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setComposing(false)}>
              {intl.formatMessage({ id: "subagentDirectory.cancel" })}
            </Button>
            <Button type="button" size="sm" disabled={pending} onClick={send}>
              {intl.formatMessage({ id: "subagentDirectory.send" })}
            </Button>
          </div>
        </div>
      ) : null}
      {feedback && feedback.kind !== "pending" ? (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          className={`px-3 pb-1.5 text-ui-sm ${feedback.kind === "error" ? "text-destructive" : "text-foreground-subtle"}`}
        >
          {feedback.text}
        </p>
      ) : null}
    </div>
  );
});

export const SubagentDirectorySidePane = memo(function SubagentDirectorySidePane({
  tab,
  onOpenSubagentSession,
}: {
  tab: SubagentDirectorySidePaneTab;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
}) {
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );
  return (
    <V4PaneConversationProvider scope={scope}>
      <SubagentDirectoryContents tab={tab} onOpenSubagentSession={onOpenSubagentSession} />
    </V4PaneConversationProvider>
  );
});

const SubagentDirectoryContents = memo(function SubagentDirectoryContents({
  tab,
  onOpenSubagentSession,
}: {
  tab: SubagentDirectorySidePaneTab;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
}) {
  const { intl } = useOrvletIntl();
  const { layer, sendCommand } = useV4Conversation();
  const [lease, setLease] = useState<SessionLease | null>(null);
  const projection = useConversationProjection(lease);
  const subagents = projection.snapshot?.subagents;
  useEffect(() => {
    const nextLease = layer.acquire(tab.parentSessionId);
    setLease(nextLease);
    return () => nextLease.release();
  }, [layer, tab.parentSessionId]);
  const directory = useSessionSubagents({
    enabled: projection.snapshot !== null,
    workspacePath: tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity,
    remoteSessionId: tab.remoteSessionId,
    sessionId: tab.parentSessionId,
    refreshKey: subagents?.revision ?? 0,
  });
  const running = subagents?.running ?? EMPTY_RUNNING;
  // Commands go to the task's own runtime; a nested directory (a subagent's subagents) is read-only.
  const canAct = tab.parentSessionId === tab.rootSessionId;
  const stopTargets = useMemo(
    () => subagentStopTargets(projection.snapshot?.backgroundWorks),
    [projection.snapshot?.backgroundWorks],
  );
  // Steer or revive: the parent task's runtime resolves the child (CommandInbox admission unchanged).
  const handleSendMessage = useCallback(
    async (item: DirectoryItem, text: string) => {
      try {
        const ack = await sendCommand(
          createCommandEnvelope({
            type: "messageSubagent",
            payload: { childSessionId: item.childSessionId, message: text },
            sessionId: tab.parentSessionId,
          }),
        );
        const outcome = readSubagentMessageAck(ack);
        if (outcome.kind === "delivered") {
          return { ok: true, text: intl.formatMessage({ id: `subagentDirectory.delivery.${outcome.delivery}` }) };
        }
        logger.warn("[subagent-directory] Message was rejected", { reason: outcome.reason });
        return {
          ok: false,
          text: intl.formatMessage({ id: "subagentDirectory.messageFailed" }, { reason: outcome.message ?? outcome.reason }),
        };
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[subagent-directory] Message failed", { error: message });
        return { ok: false, text: intl.formatMessage({ id: "subagentDirectory.messageFailed" }, { reason: message }) };
      }
    },
    [intl, sendCommand, tab.parentSessionId],
  );
  // Stop: the same command the Background tasks pane and the conversation's cards send.
  const handleStop = useCallback(
    async (_item: DirectoryItem, workId: string) => {
      try {
        const ack = await sendCommand(
          createCommandEnvelope({ type: "cancelBackgroundWork", payload: { workId }, sessionId: tab.parentSessionId }),
        );
        if (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate") {
          return { ok: true, text: intl.formatMessage({ id: "subagentDirectory.stopped" }) };
        }
        logger.warn("[subagent-directory] Stop was rejected", { status: ack.status, reasonCode: ack.reasonCode });
        return {
          ok: false,
          text: intl.formatMessage(
            { id: "subagentDirectory.stopFailed" },
            { reason: ack.message ?? ack.reasonCode ?? ack.status },
          ),
        };
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[subagent-directory] Stop failed", { error: message });
        return { ok: false, text: intl.formatMessage({ id: "subagentDirectory.stopFailed" }, { reason: message }) };
      }
    },
    [intl, sendCommand, tab.parentSessionId],
  );
  const endedTotal = subagents?.endedTotal ?? 0;
  const handleOpen = (item: DirectoryItem) => {
    onOpenSubagentSession(buildSubagentDirectoryOpenRequest(tab, item));
  };

  return (
    <div className="flex size-full min-h-0 flex-col bg-background">
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-ui-base font-semibold text-foreground">
          {intl.formatMessage({ id: "subagentDirectory.title" })}
        </h2>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
        <section>
          <h3 className="px-3 pb-1.5 text-ui-sm font-medium text-foreground-subtlest">
            {intl.formatMessage({ id: "subagentDirectory.running" })} · {running.length}
          </h3>
          {running.length > 0 ? (
            running.map((item) => (
              <DirectoryRow
                key={item.childSessionId}
                item={item}
                actions={canAct ? subagentRosterActions(item, stopTargets) : null}
                onOpen={handleOpen}
                onSendMessage={handleSendMessage}
                onStop={handleStop}
              />
            ))
          ) : (
            <p className="px-3 py-3 text-ui-base text-foreground-subtlest">
              {intl.formatMessage({ id: "subagentDirectory.runningEmpty" })}
            </p>
          )}
        </section>

        <section className="mt-5">
          <h3 className="px-3 pb-1.5 text-ui-sm font-medium text-foreground-subtlest">
            {intl.formatMessage({ id: "subagentDirectory.ended" })} · {endedTotal}
          </h3>
          {directory.ended.items.map((item) => (
            <DirectoryRow
              key={item.childSessionId}
              item={item}
              actions={canAct ? subagentRosterActions(item, stopTargets) : null}
              onOpen={handleOpen}
              onSendMessage={handleSendMessage}
              onStop={handleStop}
            />
          ))}
          {directory.ended.nextCursor ? (
            <div className="px-3 pt-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={directory.loading}
                onClick={() => void directory.loadMore()}
              >
                {intl.formatMessage({ id: "subagentDirectory.showMore" })}
              </Button>
            </div>
          ) : null}
        </section>

        {directory.error ? (
          <p role="alert" className="mx-3 mt-4 text-ui-sm text-destructive">
            {intl.formatMessage({ id: "subagentDirectory.loadFailed" })}
          </p>
        ) : null}
      </div>
    </div>
  );
});
