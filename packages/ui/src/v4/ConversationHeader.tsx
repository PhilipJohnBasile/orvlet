import type { AiLimit } from "@orvlet/shared/ai-capability-limits";
import { memo, type DragEvent, type PointerEvent, type ReactNode } from "react";
import {
  TID_V4_PANE_WORKSPACE_BADGE,
  TID_V4_SESSION_TITLE,
  TID_V4_SPLIT_CLOSE,
  TID_V4_SPLIT_OPEN,
  TID_V4_SPLIT_DOWN,
  TID_V4_SPLIT_DOWN_FULL,
  TID_V4_SPLIT_SPAN_TOGGLE,
} from "@orvlet/shared";
import {
  GripVerticalIcon,
  SquareSplitHorizontalIcon,
  SquareSplitVerticalIcon,
  XIcon,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { AgentProviderIcon } from "@/components/ui/AgentProviderIcon.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  getConversationContentWidthClassName,
  getConversationStatusPanelOffsetClassName,
} from "@/v4/conversationLayout.js";
import { LiveTurnAnnouncer, type TurnStepNarrationEvent } from "@/v4/LiveTurnAnnouncer.js";

/** The Label for a cross-workspace pane (multi-route workspace session labels will be extended here in the future). */
export interface PaneWorkspaceBadge {
  /** The name (the workspacePath basename). */
  label: string;
  /** The full route (for the tooltip). */
  workspacePath: string;
  /** Identifier for a remote workspace (SSH/WSL/Docker). */
  remote: boolean;
}

interface ConversationHeaderProps {
  /** meta.title; only observable by tests/tools, not rendered in the header. */
  title: string;
  /** Splits a new draft pane to the right (the host does not drop it when the number of leaves reaches the maximum). */
  onSplitRight?: () => void;
  /** Splits a new draft pane downward. */
  onSplitDown?: () => void;
  /** Splits a new draft pane downward spanning the full workspace width. */
  onSplitDownFullWidth?: () => void;
  /**
   * Width of this pane as an open bottom pane: "full" spans the workspace,
   * "local" stays in its column, absent when this pane is not a bottom pane.
   */
  bottomSpan?: "full" | "local";
  /** Switches this open bottom pane between full width and pane-local. */
  onToggleBottomSpan?: () => void;
  /** Closing the pane (only the primary pane is closed; a closed pane ≠ a stopped session). */
  onClosePane?: () => void;
  /** Starts dragging this pane by its grip; dropping it on another pane swaps them. */
  onPaneDragStart?: (event: DragEvent<HTMLElement>) => void;
  onPaneDragEnd?: () => void;
  /** Pointer-drag transport for the same grip swap (mouse/pen/touch). */
  onPanePointerDown?: (event: PointerEvent<HTMLElement>) => void;
  /** Marker for a cross-workspace pane (the pane workspace ≠ the shell's current workspace). */
  workspaceBadge?: PaneWorkspaceBadge;
  /** The external ACP agent that carries out this task (specs/external-agents.md). */
  externalAgent?: {
    id: string;
    title: string;
    worktree?: { path: string; branch: string };
    idleCompactionMode?: "when-you-return" | "before-cache-expires" | "never";
    lastPromptAt?: number;
    lastTurnEndedAt?: number;
    compactionHandledForPromptAt?: number;
  };
  /** Compact/Keep prompt for an idle Claude task. */
  idleCompaction?: ReactNode;
  /** Capability summary phrases for the current AI (specs/multi-ai-chat.md). */
  aiCapabilitiesSummary?: readonly string[];
  /** The stated policy for each capability this AI lacks (specs/multi-ai-chat.md). */
  aiLimits?: readonly AiLimit[];
  /** Built-in AI chip for an opened task with reported capabilities (specs/multi-ai-chat.md). */
  aiChip?: {
    label: string;
    capabilitiesSummary: readonly string[];
    limits: readonly AiLimit[];
  };
  /** The task's loop with Stop and the next run time (specs/task-loops.md). */
  loopChip?: ReactNode;
  /** The branch's pull request status menu (specs/pull-request-header-menu.md). */
  pullRequestMenu?: ReactNode;
  /** Matches the conversation timeline column alignment when a status panel is open. */
  statusPanelLayout?: "none" | "auto" | "inline";
  /** Optional live screen-reader turn/step announcement (WS-2E). */
  liveTurnEvent?: TurnStepNarrationEvent | null;
  liveTurnAnnouncement?: string | null;
}

/**
 * Visible pane actions stay in normal flow so they never cover conversation content.
 * The workbench owns all split and close behavior.
 */
function ConversationHeaderImpl({
  title,
  onSplitRight,
  onSplitDown,
  onSplitDownFullWidth,
  bottomSpan,
  onToggleBottomSpan,
  onClosePane,
  onPaneDragStart,
  onPaneDragEnd,
  onPanePointerDown,
  workspaceBadge,
  externalAgent,
  idleCompaction,
  aiCapabilitiesSummary,
  aiLimits,
  aiChip,
  loopChip,
  pullRequestMenu,
  statusPanelLayout = "none",
  liveTurnEvent,
  liveTurnAnnouncement,
}: ConversationHeaderProps) {
  const { intl } = useOrvletIntl();
  const contentWidthClassName = getConversationContentWidthClassName({
    centeredEmptyLayout: false,
    statusPanelLayout,
  });
  const summaryPanelInlineOffsetClassName =
    getConversationStatusPanelOffsetClassName(statusPanelLayout);
  const hasActions =
    Boolean(onPaneDragStart) ||
    Boolean(onPanePointerDown) ||
    Boolean(onSplitRight) ||
    Boolean(onSplitDown) ||
    Boolean(onSplitDownFullWidth) ||
    Boolean(bottomSpan && onToggleBottomSpan) ||
    Boolean(workspaceBadge) ||
    Boolean(onClosePane) ||
    Boolean(externalAgent) ||
    Boolean(aiChip) ||
    Boolean(idleCompaction) ||
    Boolean(loopChip) ||
    Boolean(pullRequestMenu);

  return (
    <>
      <span data-testid={TID_V4_SESSION_TITLE} data-title={title} className="sr-only" />
      <LiveTurnAnnouncer event={liveTurnEvent} announcement={liveTurnAnnouncement} />
      {hasActions ? (
        <div className="h-10 w-full shrink-0 border-b border-border [app-region:no-drag]">
          <div
            data-v4-pane-actions="visible"
            role="group"
            aria-label="Conversation pane controls"
            className={cn(
              "mx-auto flex h-full w-full min-w-0 flex-wrap items-center gap-1.5 px-4 py-1 @md/conversation:px-6",
              contentWidthClassName,
              summaryPanelInlineOffsetClassName,
            )}
          >
          {onPaneDragStart || onPanePointerDown ? (
            <span
              draggable={Boolean(onPaneDragStart)}
              role="button"
              tabIndex={0}
              data-v4-pane-drag-handle="true"
              aria-label="Drag to move pane"
              title="Drag to move pane"
              onDragStart={onPaneDragStart}
              onDragEnd={onPaneDragEnd}
              onPointerDown={onPanePointerDown}
              className="pointer-events-auto flex size-7 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-foreground-subtlest hover:bg-hover hover:text-foreground-subtle active:cursor-grabbing"
            >
              <GripVerticalIcon className="size-4" aria-hidden />
            </span>
          ) : null}
          {workspaceBadge ? (
            <span
              data-testid={TID_V4_PANE_WORKSPACE_BADGE}
              data-remote={workspaceBadge.remote ? "true" : "false"}
              title={workspaceBadge.workspacePath}
              className="pointer-events-auto flex h-6 max-w-[10rem] shrink items-center gap-1 rounded-md bg-surface/80 px-2 font-mono text-ui-xs text-foreground-subtle"
            >
              <span className="truncate">{workspaceBadge.label}</span>
              {workspaceBadge.remote ? (
                <span className="shrink-0">{intl.formatMessage({ id: "v4Pane.remote" })}</span>
              ) : null}
            </span>
          ) : null}
          {externalAgent ? (
            <span
              data-testid="v4-pane-external-agent"
              data-ai-chip="true"
              title={[
                externalAgent.worktree
                  ? intl.formatMessage(
                      { id: "externalAgents.chip.worktreeHint" },
                      { name: externalAgent.title, branch: externalAgent.worktree.branch },
                    )
                  : intl.formatMessage(
                      { id: "externalAgents.chip.hint" },
                      { name: externalAgent.title },
                    ),
                ...(aiCapabilitiesSummary && aiCapabilitiesSummary.length > 0
                  ? [`Can: ${aiCapabilitiesSummary.join(" · ")}`]
                  : []),
                ...(aiLimits ?? []).map((limit) => limit.text),
              ].join("\n")}
              className="pointer-events-auto flex h-6 max-w-[14rem] shrink items-center gap-1.5 rounded-md bg-surface/80 px-2 text-ui-xs text-foreground-subtle"
            >
              <AgentProviderIcon agentId={externalAgent.id} />
              <span className="truncate">{externalAgent.title}</span>
              {externalAgent.worktree ? (
                <span className="truncate font-mono text-ui-xs">
                  {externalAgent.worktree.branch}
                </span>
              ) : null}
            </span>
          ) : aiChip ? (
            <span
              data-testid="v4-pane-ai-chip"
              data-ai-chip="true"
              title={[
                aiChip.label,
                ...(aiChip.capabilitiesSummary.length > 0
                  ? [`Can: ${aiChip.capabilitiesSummary.join(" · ")}`]
                  : []),
                ...aiChip.limits.map((limit) => limit.text),
              ].join("\n")}
              className="pointer-events-auto inline-flex h-5 max-w-[24rem] shrink items-center gap-1 text-ui-sm text-foreground-subtle transition-colors hover:text-foreground"
            >
              {(() => {
                const separatorIndex = aiChip.label.indexOf(" · ");
                if (separatorIndex > 0) {
                  const providerPart = aiChip.label.slice(0, separatorIndex);
                  const modelPart = aiChip.label.slice(separatorIndex + 3);
                  return (
                    <span className="truncate">
                      <span>{providerPart}</span>
                      <span aria-hidden="true">{" · "}</span>
                      <span className="font-mono">{modelPart}</span>
                    </span>
                  );
                }
                return <span className="truncate">{aiChip.label}</span>;
              })()}
            </span>
          ) : null}
          {idleCompaction ?? null}
          {loopChip ?? null}
          {pullRequestMenu ?? null}
          {onSplitRight ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={TID_V4_SPLIT_OPEN}
              onClick={onSplitRight}
              title="Split vertically into left and right panes"
              className="gap-1.5 text-ui-sm text-foreground-subtle"
            >
              <SquareSplitHorizontalIcon className="size-3.5" aria-hidden />
              Split right
            </Button>
          ) : null}
          {onSplitDown ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={TID_V4_SPLIT_DOWN}
              onClick={onSplitDown}
              title="Split horizontally into top and bottom panes"
              className="gap-1.5 text-ui-sm text-foreground-subtle"
            >
              <SquareSplitVerticalIcon className="size-3.5" aria-hidden />
              Split down
            </Button>
          ) : null}
          {onSplitDownFullWidth ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={TID_V4_SPLIT_DOWN_FULL}
              onClick={onSplitDownFullWidth}
              title="Split down with the bottom pane spanning the full workspace width"
              className="gap-1.5 text-ui-sm text-foreground-subtle"
            >
              <SquareSplitVerticalIcon className="size-3.5" aria-hidden />
              Split down full width
            </Button>
          ) : null}
          {bottomSpan && onToggleBottomSpan ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={TID_V4_SPLIT_SPAN_TOGGLE}
              aria-pressed={bottomSpan === "full"}
              data-bottom-span={bottomSpan}
              onClick={onToggleBottomSpan}
              title={
                bottomSpan === "full"
                  ? "Keep the bottom pane in this pane's column only"
                  : "Span the bottom pane across the full workspace width"
              }
              className="gap-1.5 text-ui-sm text-foreground-subtle"
            >
              {bottomSpan === "full" ? "Pane width only" : "Full width"}
            </Button>
          ) : null}
          {onClosePane ? (
            <Button
              type="button"
              variant="outline"
              size="icon-md"
              data-testid={TID_V4_SPLIT_CLOSE}
              onClick={() => onClosePane()}
              title={intl.formatMessage({ id: "v4Pane.closePaneTitle" })}
              aria-label={intl.formatMessage({ id: "v4Pane.closePane" })}
              className="pointer-events-auto bg-[var(--color-popover)] shadow-md"
            >
              <XIcon className="size-4" />
            </Button>
          ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

export const ConversationHeader = memo(ConversationHeaderImpl);
