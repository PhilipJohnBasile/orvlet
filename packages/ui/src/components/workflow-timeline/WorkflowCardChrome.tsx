import type { ReactNode } from "react";
import { ChevronRightIcon, ListIcon, Maximize2Icon, Workflow } from "lucide-react";
import type { WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import {
  RUN_STATUS_DOT,
  RUN_STATUS_TEXT,
  STATUS_DOT,
  readWorkflowRunStopReason,
  workflowRunStopReasonMessageId,
  isWorkflowRunSuperseded,
} from "@/components/workflow-graph/run-status-presentation.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/**
 * The workflow card's surface and footer.
 *
 * Not using `ToolLayout`: the summary is `inline-flex self-start`, so the right-aligned condition cannot be placed inside. Lay out on one line:
 * icon + type text + name, right side indicator + status text + width detail + [⤢] + chevron. When the number of stations exceeds one column, there is no ordering:
 * the invisible one sits on the edge of the timeline itself.
 */
export const WORKFLOW_CARD_ICON = <Workflow className="size-4 shrink-0 text-foreground-subtle" />;

/** Related to the run status text: for the same run, the same name must be shown on the card, in the round summary, in the notification, and in the details page. */
export const WORKFLOW_RUN_KIND_ID: Record<WorkflowRunState["status"], string> = {
  pending: "chat.toolCall.workflow.card.started",
  running: "chat.toolCall.workflow.card.running",
  completed: "chat.toolCall.workflow.card.completed",
  errored: "chat.toolCall.workflow.card.errored",
  stopped: "chat.toolCall.workflow.card.stopped",
};
/**
 * The neutral status text for a run not in the live projection (eight top limits eliminated) / no cold recovery journal: the card only says, "There was once a run,"
 * without taking any ending.
 */
export const WORKFLOW_RUN_ENDED_KIND_ID = "chat.toolCall.workflow.card.ended";

/** The status text for a replaced run. */
export const WORKFLOW_RUN_SUPERSEDED_KIND_ID = "chat.toolCall.workflow.card.superseded";

/**
 * The single source of truth for the status label: `stopped ∧ superseded` reads "was replaced", otherwise it is determined by the state lookup table. Three call sites (card, round-out summary,
 * the old host operation card) all go here, otherwise the same replaced run is labelled "Stopped" in one place and "Superseded" in another.
 */
export function workflowRunKindMessageId(run: {
  status: WorkflowRunState["status"];
  stopReason?: unknown;
}): string {
  return isWorkflowRunSuperseded(run)
    ? WORKFLOW_RUN_SUPERSEDED_KIND_ID
    : WORKFLOW_RUN_KIND_ID[run.status];
}

/** run-level status: indicator light + label, always rendered (unchanged). */
export function WorkflowRunStatus({
  className,
  status,
  run,
  testId,
}: {
  /** Fallback for when `run.status` is absent (at least one must be provided). */
  status?: WorkflowRunState["status"];
  /**
   * With `stopReason`, the (projects) source object for the run / link summary: the `stopped` reason label follows the state label.
   * It is read structurally, not tied to a particular protocol type.
   *
   * `resumable` is **state**, following the run coming from the CLI,
   * when present and true, a word is added after the reason. The UI never proves it from status — "It has been stopped" does not imply resumable.
   */
  run?:
    | { status: WorkflowRunState["status"]; stopReason?: unknown; resumable?: unknown }
    | undefined;
  className?: string;
  testId?: string;
}) {
  const { intl } = useOrvletIntl();
  const effectiveStatus = status ?? run?.status ?? "pending";
  const reason =
    run === undefined ? undefined : readWorkflowRunStopReason({ ...run, status: effectiveStatus });
  return (
    <span className={cn("flex shrink-0 items-center gap-1.5", className)}>
      <span
        aria-hidden
        className={cn("wf-lamp size-2 shrink-0 rounded-full", RUN_STATUS_DOT[effectiveStatus])}
      />
      {/* Status label keyed by value: the old label exits, the new one enters. */}
      <span
        className={cn("wf-swap text-ui-sm", RUN_STATUS_TEXT[effectiveStatus])}
        data-testid={testId}
        key={effectiveStatus}
      >
        {intl.formatMessage({ id: `chat.toolCall.workflow.run.status.${effectiveStatus}` })}
      </span>
      {reason ? (
        <span
          className="text-ui-sm text-foreground-subtlest"
          data-testid={testId ? `${testId}-reason` : undefined}
        >
          · {intl.formatMessage({ id: workflowRunStopReasonMessageId(reason) })}
        </span>
      ) : null}
      {/* Resumable status indicator indicating the workflow run can be resumed */}
      {run?.resumable === true ? (
        <span
          className="text-ui-sm text-foreground-subtlest"
          data-testid={testId ? `${testId}-resumable` : undefined}
        >
          · {intl.formatMessage({ id: "chat.toolCall.workflow.run.resumable" })}
        </span>
      ) : null}
    </span>
  );
}

/** Statistical (not connected yet) run)Status: The empty lights + One word ( compiled"). */
export function WorkflowStaticStatus({ word }: { word: string }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", STATUS_DOT.pending)} />
      <span className="text-ui-sm text-foreground-subtle" data-testid="workflow-card-static-status">
        {word}
      </span>
    </span>
  );
}

export function WorkflowCardHeader({
  detail,
  detailTitle,
  expanded,
  kind,
  leading,
  live = false,
  name,
  onOpenDetails,
  onToggle,
  status,
  toggleLabel: toggleLabelOverride,
  trailing,
}: {
  /** Specification of the word; when the string changes the word according to the text (changing the word is hanging, broadcasting) wf-swap). */
  kind: ReactNode;
  name: string;
  /** The use of lighting (and ToolLayout of isRunning The same expression). */
  live?: boolean;
  status?: ReactNode;
  detail?: string;
  /** The detail series tooltip; Only the sub-agent model is given when present (intensity and standards are connected here). */
  detailTitle?: string;
  /** The state of the slot before the slot (the round summary of the question answering chip). */
  leading?: ReactNode;
  /** After the details,⤢ The previous edition of the edition (the edition) Resume put it in the table). */
  trailing?: ReactNode;
  onOpenDetails?: () => void;
  expanded: boolean;
  /** The absence is not overlaped ( forceOpen / canToggle=false). */
  onToggle?: () => void;
  /** Custom toggle accessibility label; defaults to expand/collapse details. */
  toggleLabel?: string;
}) {
  const { intl } = useOrvletIntl();
  const openLabel = intl.formatMessage({ id: "chat.toolCall.workflow.openRunDetails" });
  const toggleLabel =
    toggleLabelOverride ??
    intl.formatMessage({
      id: expanded ? "chat.toolCall.collapseDetails" : "chat.toolCall.expandDetails",
    });
  return (
    <div
      className="flex min-w-0 items-center gap-2 text-ui-base"
      data-testid="workflow-card-header"
    >
      {WORKFLOW_CARD_ICON}
      {/* Replacement of the word according to the text ( key=The new word, the old word, returns to the new word wf-swap Must be packed in light
          animated-gradient-text **outside**:background-clip:text Only to this level of writing,
          When the element is transform/opacity animations refer to the
          independent graphic layer, the word becomes transparent — there is
          only a piece of emptiness on the table. */}
      <span className="shrink-0 whitespace-nowrap font-medium" data-testid="workflow-card-kind">
        <span className="wf-swap" key={typeof kind === "string" ? kind : undefined}>
          <span className={live ? "animated-gradient-text" : "text-foreground"}>{kind}</span>
        </span>
      </span>
      <span
        // The name is UI The text; tool summary and cancellation status shared card tables must be submitted to the same amendment.
        className="min-w-0 flex-1 truncate text-foreground-subtle"
        data-testid="workflow-card-name"
        title={name}
      >
        {name}
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {leading}
        {status}
        {detail === undefined || detail.length === 0 ? null : (
          <span
            className="text-ui-base tabular-nums text-foreground-subtlest"
            data-testid="workflow-card-detail"
            {...(detailTitle === undefined ? {} : { title: detailTitle })}
          >
            {detail}
          </span>
        )}
        {trailing}
        {onOpenDetails === undefined ? null : (
          <ControlHintTooltip title={openLabel} side="top">
            <Button
              aria-label={openLabel}
              data-testid="workflow-card-open-details"
              onClick={onOpenDetails}
              size="icon-md"
              type="button"
              variant="ghost"
            >
              <Maximize2Icon className="size-3.5" />
            </Button>
          </ControlHintTooltip>
        )}
        {onToggle === undefined ? null : (
          <Button
            aria-expanded={expanded}
            aria-label={toggleLabel}
            data-testid="workflow-card-toggle"
            onClick={onToggle}
            size="icon-md"
            type="button"
            variant="ghost"
          >
            <ChevronRightIcon
              className={cn("size-4 transition-transform", expanded && "rotate-90")}
            />
          </Button>
        )}
      </span>
    </div>
  );
}

/** Page of the foot: lighting + The state word + List of Symbols + Every part of use `·` Separated + The end of the failure (in the end of failure) Resume). */
export function WorkflowCardFooter({
  parts = [],
  status,
  trailing,
}: {
  status: WorkflowRunState["status"];
  /** Summary of sections; absence or only painting lights, state words and trailing. */
  parts?: readonly string[];
  trailing?: ReactNode;
}) {
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-ui-sm text-foreground-subtle"
      data-testid="workflow-card-footer"
    >
      <WorkflowRunStatus status={status} />
      {parts.length > 0 ? (
        <>
          <ListIcon aria-hidden className="size-3.5 shrink-0 text-foreground-subtlest" />
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 tabular-nums">
            {parts.map((part, i) => (
              <span className="flex items-center gap-x-2" key={i}>
                {i > 0 ? (
                  <span aria-hidden className="text-foreground-subtlest">
                    ·
                  </span>
                ) : null}
                <span>{part}</span>
              </span>
            ))}
          </span>
        </>
      ) : null}
      {trailing}
    </div>
  );
}
