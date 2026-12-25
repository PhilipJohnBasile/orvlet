import { Hourglass, MessageCircleQuestion, Workflow } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { WorkflowNotificationMeta } from "@orvlet/shared/orvlet-protocol-v4";
import { CodeBlock, CodeBlockHeader } from "@/components/ai-elements/code-block.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { Theme } from "@/useTheme.js";
import { workflowRunQuestionWaitedLabel } from "@/app-shell/workflowRunQuestions.js";
import { WorkflowNotificationArtifactChips } from "@/v4/WorkflowNotificationArtifactChips.js";

/**
 * The background workflow notification.
 *
 * The manifest form of the account has been rejected (e.g. "too flowery"); change the tool card wording:
 * the notification line and the ordinary tool call line look completely identical (ToolLayout: icon + kindLabel + primaryText + open body).
 * Data agreement / launch side / hydration / pendingQuestions are all still in place — this is only a presentation-level change.
 *
 * Pure presentation: the join result (onOpenRun / pendingQids) is injected by the host after projection analysis; the component does not hold its own store,
 * so that it can be tested (started) with renderToStaticMarkup (forceOpen passed to ToolLayout).
 */

/** Base name for the notify root node's testid. */
const TID_CHAT_WORKFLOW_NOTIFICATION_ROW = "chat-workflow-notification-row";

/** One-line summary at the top for the photo escalate card: the summary is just "what's probably asked"; the whole text is in the opening body. */
const INLINE_PREVIEW_MAX_LENGTH = 160;

const TERMINAL_ICON = <Workflow className="size-4 shrink-0 text-foreground-subtle" />;
const ESCALATION_ICON = (
  <MessageCircleQuestion className="size-4 shrink-0 text-foreground-subtle" />
);

/** The problem (problem) / result prose: photo escalate / submit-result use the border-border bg-panel style. */
const PANEL_CLASS =
  "whitespace-pre-wrap break-words rounded-lg border border-border bg-panel px-4 py-3 text-ui-base leading-5";
/** Failed/error panel: the photo resolve-question outcome uses border-destructive/40 styling (not a line failure indicator). */
const ERROR_PANEL_CLASS =
  "whitespace-pre-wrap break-words rounded-lg border border-destructive/40 bg-panel px-4 py-3 text-ui-base leading-5 text-foreground";

/** Cut into a one-line summary: collapse the line into spaces; super-long text is truncated (image) escalate by Car toInlinePreview. */
function toInlinePreview(value: string): string | undefined {
  const collapsed = value.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.length > INLINE_PREVIEW_MAX_LENGTH
    ? `${collapsed.slice(0, INLINE_PREVIEW_MAX_LENGTH)}…`
    : collapsed;
}

const TERMINAL_KIND_LABEL_ID: Record<"completed" | "errored" | "stopped", string> = {
  completed: "chat.backgroundResult.workflow.completed",
  errored: "chat.backgroundResult.workflow.errored",
  stopped: "chat.backgroundResult.workflow.stopped",
};

/** stall to do kindLabel: run They are running, just 20 There is no one successful model request. */
const STALL_KIND_LABEL_ID = "chat.backgroundResult.workflow.stall";
const STALL_ICON = <Hourglass className="size-4 shrink-0 text-foreground-subtle" />;

/** Opening one in the body `label: value` The fact ( stall Long waiting time / Causes / concurrency count). */
function factLine(label: string, value: string, key: string) {
  return (
    <p key={key} className="text-ui-sm text-foreground-subtle">
      <span className="text-foreground-subtlest">{label}</span> {value}
    </p>
  );
}

/**
 * Upgrades kindLabel to three states (by pendingQuestions conversion, same
 * logic as the manifest:
 *   pendingQids includes qid → waiting (waiting for an answer);
 *   run present and qid absent → answered (the question has been answered);
 *   run not present (pendingQids === undefined) → asked (neutral: I have a
 *   question.)
 * No flashing shimmer — shimmer means "working"; the problem of staying
 * etc. is the main agent's.
 */
function escalationState(
  pendingQids: ReadonlySet<string> | undefined,
  qid: string,
): "waiting" | "answered" | "asked" {
  if (pendingQids === undefined) return "asked";
  return pendingQids.has(qid) ? "waiting" : "answered";
}

interface WorkflowNotificationToolRowProps {
  notification: WorkflowNotificationMeta;
  /** run name = originMeta.title (CLI Authority given, not localized). */
  runName: string;
  /** testid The postpartum + ToolLayout persist key, take unit.key. */
  testIdKey: string;
  /** CodeBlock The subject of application ( json result Go to it). */
  theme: Theme;
  /** Pre-linked opening run Detailed feedback; unable to open the body without rendering the ”Open Running Details” link. */
  onOpenRun?: () => void;
  /**
   * Pre-linked open-artifact tab, host join injection, with `onOpenRun`).
   * When absent, chips still render, just not clickable — "what was
   * delivered is a fact; whether it can be opened is a capability.
   */
  onOpenArtifact?: (artifactId: string) => void;
  /** Upgrading line on the present link: undefined = run Not in the live projection; Set Included qid = Waiting; Not included = Answered. */
  pendingQids?: ReadonlySet<string>;
  /** Tested/The host is forced to open (transmission) ToolLayout.forceOpen); The product is defaultly overlap. */
  forceOpen?: boolean;
}

export function WorkflowNotificationToolRow({
  notification,
  runName,
  testIdKey,
  theme,
  onOpenRun,
  onOpenArtifact,
  pendingQids,
  forceOpen = false,
}: WorkflowNotificationToolRowProps) {
  const { intl } = useOrvletIntl();

  // Waiting for a long time should also be taken away when there is no incident flow (stop) run Not just the incident), according to a fixed interval"now".
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const openRunLink = onOpenRun ? (
    <button
      type="button"
      onClick={onOpenRun}
      className="text-ui-sm text-foreground-subtle decoration-dotted underline-offset-2 hover:text-foreground hover:underline"
    >
      {intl.formatMessage({ id: "chat.toolCall.workflow.openRunDetails" })}
    </button>
  ) : null;

  const isEscalation = notification.kind === "escalation";
  const isStall = notification.kind === "stall";

  // kindLabel + primaryText + The body is opened and made according to three categories of notifications.
  const escalationView = isEscalation ? escalationState(pendingQids, notification.qid) : undefined;

  // stopped The reason is there kindLabel and after.
  const stopReason =
    notification.kind === "terminal" && notification.status === "stopped"
      ? notification.stopReason
      : undefined;
  const kindLabel = isEscalation
    ? intl.formatMessage({ id: `chat.backgroundResult.workflow.${escalationView!}` })
    : isStall
      ? intl.formatMessage({ id: STALL_KIND_LABEL_ID })
      : stopReason !== undefined
        ? `${intl.formatMessage({ id: TERMINAL_KIND_LABEL_ID[notification.status] })} · ${intl.formatMessage({ id: `chat.toolCall.workflow.run.stopReason.${stopReason}` })}`
        : intl.formatMessage({ id: TERMINAL_KIND_LABEL_ID[notification.status] });

  const primaryText = useMemo(() => {
    if (notification.kind === "terminal" || notification.kind === "stall") {
      return (
        <span className="inline-flex min-w-0 items-center gap-2">
          <span aria-hidden>·</span>
          <span className="min-w-0 truncate">{runName}</span>
        </span>
      );
    }
    const preview = toInlinePreview(notification.question);
    return <span className="min-w-0 truncate">{preview ?? runName}</span>;
  }, [notification, runName]);

  // Chips returned by the header.
  // Passed to ToolLayout's `secondaryText`, combined with the existing
  // `hideSecondaryTextWhenOpen` — only when the header overlaps the opened
  // text do the result chips repeat.
  const artifactChips =
    notification.kind === "terminal" &&
    notification.artifacts !== undefined &&
    notification.artifacts.length > 0 ? (
      <span className="inline-flex min-w-0 items-center gap-2">
        <span aria-hidden>·</span>
        <WorkflowNotificationArtifactChips
          artifacts={notification.artifacts}
          {...(notification.artifactsTruncated === undefined
            ? {}
            : { truncated: notification.artifactsTruncated })}
          {...(onOpenArtifact === undefined ? {} : { onOpenArtifact })}
        />
      </span>
    ) : undefined;

  // Opening: the final view artifact (errored / provider stopped error, otherwise result); escalation is a constant concern,
  // stall: we're waiting for the facts.
  const hasDetails =
    notification.kind === "escalation" || notification.kind === "stall"
      ? true
      : notification.error !== undefined
        ? true
        : Boolean(notification.result);

  const waited =
    escalationView === "waiting" && notification.kind === "escalation"
      ? workflowRunQuestionWaitedLabel(notification.askedAt, now, (descriptor, values) =>
          intl.formatMessage(descriptor, values),
        )
      : undefined;

  const renderContent = useCallback(() => {
    if (notification.kind === "escalation") {
      const contextHeading = intl.formatMessage({ id: "chat.toolCall.workflow.escalate.context" });
      return (
        <div className="space-y-3">
          {/* The full text of the question (without quoting the original answer) — the answer is next to ResolveWorkflowQuestion and Carrie). */}
          <p className={`${PANEL_CLASS} text-foreground`}>{notification.question}</p>
          {notification.context !== undefined ? (
            <section className="space-y-1.5">
              <h4 className="text-ui-sm font-medium text-foreground-subtlest">{contextHeading}</h4>
              <p className={`${PANEL_CLASS} text-foreground-subtle`}>{notification.context}</p>
            </section>
          ) : null}
          {waited ? <p className="text-ui-sm text-foreground-subtle">{waited}</p> : null}
          {openRunLink}
        </div>
      );
    }

    if (notification.kind === "stall") {
      const minutes = Math.max(1, Math.round(notification.sinceMs / 60_000));
      return (
        <div className="space-y-1" data-testid="workflow-notification-stall">
          <p className={`${PANEL_CLASS} text-foreground`}>
            {intl.formatMessage({ id: "chat.backgroundResult.workflow.stall.body" }, { minutes })}
          </p>
          {notification.reason !== undefined
            ? factLine(
                intl.formatMessage({ id: "chat.backgroundResult.workflow.stall.reason" }),
                notification.reason,
                "reason",
              )
            : null}
          {notification.cap !== undefined
            ? factLine(
                intl.formatMessage({ id: "chat.backgroundResult.workflow.stall.cap" }),
                String(notification.cap),
                "cap",
              )
            : null}
          {openRunLink}
        </div>
      );
    }

    // errored, or stopped and a clear mistake ( provider / interrupted): The wrong panel.
    if (notification.error !== undefined) {
      return (
        <div className="space-y-3">
          <p className={ERROR_PANEL_CLASS}>{notification.error}</p>
          {openRunLink}
        </div>
      );
    }

    // completed / stopped: Only showing result (prose <p> / json CodeBlock, Photo submit-result The practice).
    const { result, resultForm } = notification;
    let resultCode = result ?? "";
    if (resultForm === "json") {
      try {
        resultCode = JSON.stringify(JSON.parse(resultCode), null, 2);
      } catch {
        /* History is cut JSON Keep the original text and do not leave the result. */
      }
    }
    return (
      <div className="mb-2 min-w-0 space-y-2" data-testid="workflow-notification-result">
        {resultForm === "json" ? (
          <CodeBlock
            appTheme={theme}
            code={resultCode}
            language="json"
            className="border border-border bg-card"
            contentClassName="max-h-80 overflow-auto"
            wrapLongLines
          >
            <CodeBlockHeader className="pl-3 pr-2 pt-2" language="json" />
          </CodeBlock>
        ) : (
          <p className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-ui-base leading-relaxed text-foreground">
            {result}
          </p>
        )}
        {openRunLink}
      </div>
    );
  }, [notification, theme, waited, openRunLink, intl]);

  const toolId = `${TID_CHAT_WORKFLOW_NOTIFICATION_ROW}-${testIdKey}`;

  return (
    <div data-testid={toolId}>
      <ToolLayout
        toolId={toolId}
        persistOpenKey={toolId}
        icon={isEscalation ? ESCALATION_ICON : isStall ? STALL_ICON : TERMINAL_ICON}
        // The symbol has been kind to distinguish; showIcon The absence is shown.
        canToggle={hasDetails}
        forceOpen={forceOpen && hasDetails}
        hideSecondaryTextWhenOpen
        kindLabel={kindLabel}
        primaryText={primaryText}
        secondaryText={artifactChips}
        // The key:**No**go to ToolLayout of failure status The device (that is the word “this call is broken”);
        // "The workflow fails.” by kindLabel The wrong details are not being opened isRunning (none shimmer).
        title={runName}
        renderContent={hasDetails ? renderContent : undefined}
      />
    </div>
  );
}
