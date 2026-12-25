import { useContext, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { BrainIcon, ChevronRightIcon } from "lucide-react";
import { testId, TID_TOOL_SUMMARY_TRIGGER } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { useBottomFollowingScroll } from "@/mentions/components/scrollMask.js";
import { QueuedSummaryContent } from "@/ToolCallBlocks/QueuedSummaryContent.js";
import {
  SummaryGroupBoundaryContext,
  SummaryIconOnlyContext,
  SummaryPreviewContext,
} from "@/ToolCallBlocks/summaryGroupContext.js";

export {
  SummaryGroupBoundaryContext,
  SummaryIconOnlyContext,
  SummaryPreviewContext,
  type SummaryGroupBoundaryContextValue,
} from "@/ToolCallBlocks/summaryGroupContext.js";

export interface ToolSummaryAction {
  ariaLabel: string;
  onActivate: () => void;
  testId?: string;
}

export function handleToolSummaryActionKeyDown(
  event: Pick<KeyboardEvent<HTMLDivElement>, "key" | "preventDefault">,
  onActivate: () => void,
): boolean {
  if (event.key !== "Enter" && event.key !== " ") {
    return false;
  }

  event.preventDefault();
  onActivate();
  return true;
}

interface ToolSummaryRowProps {
  action?: ToolSummaryAction;
  animateContent: boolean;
  canToggle: boolean;
  contentKey: string;
  contentRefreshVersion?: string;
  diffCount?: ReactNode;
  disableContentAnimation: boolean;
  forceOpen: boolean;
  icon: ReactNode;
  isExpanded: boolean;
  kindDetail?: ReactNode;
  kindLabel: ReactNode;
  kindLabelClassName: string;
  primaryText: ReactNode;
  prioritizePrimaryText?: boolean;
  secondaryText?: ReactNode;
  separator?: ReactNode;
  showIcon: boolean;
  sourceLabel?: ReactNode;
  statusNode?: ReactNode;
  title?: string;
  toggleAriaLabel: string;
  controlsId?: string;
  toolId: string;
}

function SummaryLeadingContent({
  icon,
  kindDetail,
  kindLabel,
  kindLabelClassName,
  showIcon,
  sourceLabel,
  prioritizePrimaryText,
}: Pick<
  ToolSummaryRowProps,
  | "icon"
  | "kindDetail"
  | "kindLabel"
  | "kindLabelClassName"
  | "prioritizePrimaryText"
  | "showIcon"
  | "sourceLabel"
>) {
  // Collapsed running group headers reuse completed tool summaries; shimmer signals that
  // the enclosing summary group is still active without mutating the tool row's own status.
  const preview = useContext(SummaryPreviewContext);
  return (
    <>
      {showIcon ? (
        <span
          data-summary-leading-icon
          className="shrink-0 text-foreground-subtlest [&_svg]:text-foreground-subtlest"
        >
          {icon}
        </span>
      ) : null}
      {kindLabel != null && kindLabel !== false && kindLabel !== "" ? (
        <span
          className={cn(
            "tool-summary-kind-label",
            kindLabelClassName,
            preview && "animated-gradient-text animated-gradient-text-subtle",
            prioritizePrimaryText && "@max-[360px]/conversation:hidden",
          )}
        >
          {kindLabel}
        </span>
      ) : null}
      {kindDetail ? <span className="min-w-0 shrink-0">{kindDetail}</span> : null}
      {sourceLabel ? (
        <span
          className={cn(
            "shrink-0 rounded-md border border-border bg-background-alt px-1.5 py-0.5 text-ui-xs leading-none text-foreground-subtlest",
            prioritizePrimaryText && "@max-[360px]/conversation:hidden",
          )}
        >
          {sourceLabel}
        </span>
      ) : null}
    </>
  );
}

function SummaryContent({
  animateContent,
  contentKey,
  contentRefreshVersion,
  diffCount,
  disableContentAnimation,
  isExpanded,
  primaryText,
  prioritizePrimaryText,
  secondaryText,
  separator,
  statusNode,
}: Pick<
  ToolSummaryRowProps,
  | "animateContent"
  | "contentKey"
  | "contentRefreshVersion"
  | "diffCount"
  | "disableContentAnimation"
  | "isExpanded"
  | "primaryText"
  | "prioritizePrimaryText"
  | "secondaryText"
  | "separator"
  | "statusNode"
>) {
  const hasSummaryContent = [primaryText, secondaryText, diffCount, statusNode].some(
    (node) => node != null && node !== false && node !== "",
  );

  // Starting can initially empty summary, but rendering empty flex The container, the title line gap
  // It will be in category—The empty container—The flags are calculated twice, visually forming an unusual emptiness.
  if (!hasSummaryContent) {
    return null;
  }

  return (
    <div
      className={cn(
        "tool-summary-content min-w-0 flex max-w-full items-center gap-2 text-foreground-subtlest",
        prioritizePrimaryText && "flex-1 overflow-hidden",
      )}
    >
      {separator != null ? (
        <span className="shrink-0 text-foreground-subtlest">{separator}</span>
      ) : null}
      <QueuedSummaryContent
        contentKey={contentKey}
        contentRefreshVersion={contentRefreshVersion}
        primaryText={primaryText}
        secondaryText={secondaryText}
        trailingText={diffCount}
        enabled={animateContent && !isExpanded}
        disableAnimation={disableContentAnimation}
      />
      {statusNode}
    </div>
  );
}

export function ToolSummaryRow(props: ToolSummaryRowProps) {
  const preview = useContext(SummaryPreviewContext);
  const iconOnly = useContext(SummaryIconOnlyContext);
  const { action, canToggle, controlsId, forceOpen, isExpanded, title, toggleAriaLabel, toolId } = props;

  if (iconOnly) {
    return <>{props.icon}</>;
  }

  const sharedContent = (
    <>
      <SummaryLeadingContent {...props} />
      <SummaryContent {...props} />
    </>
  );

  if (preview) {
    return (
      <div
        data-summary-preview="true"
        className="group/tool-summary flex min-w-0 max-w-full items-center gap-2 text-ui-base"
      >
        {sharedContent}
      </div>
    );
  }

  if (action) {
    return (
      <div
        data-testid={action.testId ?? testId(TID_TOOL_SUMMARY_TRIGGER, toolId)}
        role="button"
        tabIndex={0}
        aria-label={action.ariaLabel}
        onClick={action.onActivate}
        onKeyDown={(event) => handleToolSummaryActionKeyDown(event, action.onActivate)}
        className="group/tool-summary inline-flex max-w-full cursor-pointer items-center gap-2 self-start text-left text-ui-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
        title={title}
      >
        {sharedContent}
      </div>
    );
  }

  if (canToggle) {
    return (
      <CollapsibleTrigger asChild>
        <div
          data-testid={testId(TID_TOOL_SUMMARY_TRIGGER, toolId)}
          role="button"
          tabIndex={0}
          aria-expanded={isExpanded}
          aria-controls={controlsId}
          aria-label={toggleAriaLabel}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") {
              return;
            }

            // The summary may contain a file preview button, so it cannot be wrapped in a
            // full-width native button; preserve div trigger semantics and keyboard activation.
            event.preventDefault();
            event.currentTarget.click();
          }}
          className="group/tool-summary inline-flex max-w-full cursor-pointer items-center gap-2 self-start text-left text-ui-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
          title={title}
        >
          {sharedContent}
          <ChevronRightIcon
            data-summary-chevron
            aria-hidden
            className={cn(
              "size-4 text-foreground-subtlest opacity-0 transition-transform transition-opacity duration-200 ease-out will-change-transform group-hover/tool-summary:opacity-100 shrink-0",
              isExpanded ? "rotate-90 opacity-100" : "rotate-0",
              forceOpen && "opacity-100",
            )}
          />
        </div>
      </CollapsibleTrigger>
    );
  }

  return (
    <div
      data-testid={testId(TID_TOOL_SUMMARY_TRIGGER, toolId)}
      className="group/tool-summary cursor-default flex w-full items-center gap-2 text-left text-ui-base transition-colors focus-visible:outline-none"
      title={title}
    >
      {sharedContent}
    </div>
  );
}

export interface ConsecutiveSummaryGroupProps {
  /** Live rolling single-line preview rendered while the group is collapsed and structurally active. */
  summary: ReactNode;
  /** Expanded chronological steps (reasoning blocks and tool rows). */
  children: ReactNode;
  /** Stable key identifying the currently active/latest step for `QueuedSummaryContent` transitions. */
  contentKey: string;
  /** Optional version token that updates the current step in place without triggering a new roll. */
  refreshVersion?: string | number;
  /** Compact settled statistics label shown when closed or expanded (also used as accessible name). */
  statistics: string;
  /** Optional representative icon node rendered via `SummaryIconOnlyContext`; defaults to `BrainIcon`. */
  statisticsIcon?: ReactNode;
  /** Optional collapsed statistics override (for example, deduplicated changed-file chips). */
  collapsedStatistics?: ReactNode;
  /** Last rowId in the group; compared with `SummaryGroupBoundaryContext.tailRowId` for structural closure. */
  lastRowId: number;
  /** True while at least one item inside the group is actively streaming or running. */
  hasActiveItem: boolean;
  /** Optional initial disclosure state (defaults to collapsed). */
  defaultOpen?: boolean;
  /** Optional explicit running override when rendered outside `SummaryGroupBoundaryContext`. */
  isGroupRunning?: boolean;
}

/**
 * Collapsible container for consecutive reasoning and summary-eligible tool steps.
 * Owns only its local open state; step summaries continue to come from each row's own renderer.
 */
export function ConsecutiveSummaryGroup({
  summary,
  children,
  contentKey,
  refreshVersion,
  statistics,
  statisticsIcon,
  collapsedStatistics,
  lastRowId,
  hasActiveItem,
  defaultOpen = false,
  isGroupRunning,
}: ConsecutiveSummaryGroupProps) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();
  const scroll = useBottomFollowingScroll(open, children);
  const boundary = useContext(SummaryGroupBoundaryContext);
  // Brief gaps between consecutive tools do not close the group; only structural closure
  // (a later boundary row or turn completion) transitions the header to settled statistics.
  const groupRunning =
    isGroupRunning ?? (boundary.taskRunning && boundary.tailRowId === lastRowId);
  const normalizedRefreshVersion = refreshVersion === undefined ? undefined : String(refreshVersion);

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="min-w-0"
      data-consecutive-summary-group=""
      data-group-running={String(groupRunning)}
    >
      <CollapsibleTrigger asChild>
        <div
          role="button"
          tabIndex={0}
          aria-expanded={open}
          aria-controls={contentId}
          aria-label={statistics}
          data-summary-group-trigger=""
          onKeyDown={(event) =>
            handleToolSummaryActionKeyDown(event, () => setOpen((value) => !value))
          }
          className="group/tool-summary flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-2 text-ui-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
        >
          {open || !groupRunning ? (
            <>
              <span
                data-summary-group-icon=""
                className="flex size-4 shrink-0 items-center justify-center text-foreground-subtle group-hover/tool-summary:text-foreground [&_svg]:size-4 [&_svg]:text-current"
              >
                <SummaryPreviewContext.Provider value={true}>
                  <SummaryIconOnlyContext.Provider value={true}>
                    {statisticsIcon ?? <BrainIcon className="size-4" />}
                  </SummaryIconOnlyContext.Provider>
                </SummaryPreviewContext.Provider>
              </span>
              <span
                className={cn(
                  "min-w-0 truncate text-foreground-subtle",
                  groupRunning &&
                    !hasActiveItem &&
                    "animated-gradient-text animated-gradient-text-subtle",
                )}
                data-summary-group-statistics=""
                title={statistics}
              >
                {open ? statistics : (collapsedStatistics ?? statistics)}
              </span>
            </>
          ) : (
            <div
              data-summary-group-preview="true"
              className="pointer-events-none flex min-w-0 items-center [&_button]:pointer-events-none"
              inert
            >
              <SummaryPreviewContext.Provider value={true}>
                <QueuedSummaryContent
                  contentKey={contentKey}
                  contentRefreshVersion={normalizedRefreshVersion}
                  primaryText={summary}
                  enabled={groupRunning}
                />
              </SummaryPreviewContext.Provider>
            </div>
          )}
          <ChevronRightIcon
            data-summary-chevron=""
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-foreground-subtlest opacity-0 transition-transform transition-opacity duration-200 ease-out group-hover/tool-summary:opacity-100 group-focus-visible/tool-summary:opacity-100",
              open && "rotate-90 opacity-100",
            )}
          />
        </div>
      </CollapsibleTrigger>
      <CollapsibleContent id={contentId}>
        <div
          ref={scroll.scrollRef}
          data-summary-group-scroll=""
          data-scroll-mask={scroll.maskData}
          onScroll={scroll.onScroll}
          style={scroll.maskStyle}
          className="mt-2 max-h-[calc(16lh+30*var(--spacing))] overflow-y-auto text-ui-base"
        >
          <div
            ref={scroll.contentRef}
            className="relative ml-2 flex flex-col gap-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-border [&_[data-summary-leading-icon]]:hidden [&_[data-reasoning-content]>div>div]:pt-1 [&_[data-reasoning-scroll-mask]]:ml-0 [&_[data-reasoning-scroll-mask]]:border-l-0 [&_[data-reasoning-scroll-mask]]:pl-0"
            data-conversation-work-items="group"
          >
            {children}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
