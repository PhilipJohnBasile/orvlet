// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The ConversationHeader rendered at the top of the conversation layout,
// extracted verbatim. Pure render helper: no hooks, all state stays in SessionPane.
import type { DragEvent, PointerEvent, ReactNode } from "react";
import type { ModelSelectionView } from "@orvlet/services";
import type { ITaskLoopService } from "@orvlet/services";
import type { TaskLoopSnapshot } from "@orvlet/shared";
import type { SessionAi } from "@orvlet/shared/ai-participants";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { aiCapabilitySummary, aiLimits } from "@orvlet/shared/ai-capability-limits";
import { builtInAiChipLabel } from "@/lib/modelSelectionGroups.js";
import { TaskLoopChip } from "@/task-loops/TaskLoopStatus.js";
import { ConversationHeader, type PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";
import { IdleExternalAgentCompactChip } from "@/v4/IdleExternalAgentCompactChip.js";

export interface SessionPaneConversationHeaderProps {
  readonly snapshot: ConversationSnapshot | null | undefined;
  readonly statusPanelLayout: "none" | "auto" | "inline";
  readonly onSplitRight?: () => void;
  readonly onSplitDown?: () => void;
  readonly onSplitDownFullWidth?: () => void;
  readonly bottomSpan?: "full" | "local";
  readonly onToggleBottomSpan?: () => void;
  readonly onClosePane?: () => void;
  readonly onPaneDragStart?: (event: DragEvent<HTMLElement>) => void;
  readonly onPaneDragEnd?: () => void;
  readonly onPanePointerDown?: (event: PointerEvent<HTMLElement>) => void;
  readonly workspaceBadge?: PaneWorkspaceBadge;
  readonly sessionAi: SessionAi;
  readonly sessionId: string | null;
  readonly modelSelectionView: ModelSelectionView | null;
  readonly requestCompact: () => Promise<void>;
  readonly keepForPrompt: (lastPromptAt: number) => Promise<void>;
  readonly taskLoopChipVisible: boolean;
  readonly taskLoop: TaskLoopSnapshot | null;
  readonly taskLoopService: ITaskLoopService | null;
  readonly hasSplitOrPaneHeader: boolean;
  readonly branchPullRequestMenu: ReactNode;
}

export function SessionPaneConversationHeader(props: SessionPaneConversationHeaderProps) {
  const { snapshot, sessionAi, sessionId } = props;
  return (
    <ConversationHeader
      title={snapshot?.meta.title ?? ""}
      statusPanelLayout={props.statusPanelLayout}
      onSplitRight={props.onSplitRight}
      onSplitDown={props.onSplitDown}
      onSplitDownFullWidth={props.onSplitDownFullWidth}
      bottomSpan={props.bottomSpan}
      onToggleBottomSpan={props.onToggleBottomSpan}
      onClosePane={props.onClosePane}
      onPaneDragStart={props.onPaneDragStart}
      onPaneDragEnd={props.onPaneDragEnd}
      onPanePointerDown={props.onPanePointerDown}
      workspaceBadge={props.workspaceBadge}
      {...(snapshot?.config.externalAgent
        ? {
            externalAgent: snapshot.config.externalAgent,
            aiCapabilitiesSummary: aiCapabilitySummary(sessionAi.capabilities),
            aiLimits: aiLimits(sessionAi.capabilities),
          }
        : sessionId !== null &&
            snapshot?.sessionId === sessionId &&
            sessionAi.capabilities.source === "reported" &&
            (Boolean(props.onClosePane) ||
              Boolean(props.onPaneDragStart) ||
              Boolean(props.onPanePointerDown) ||
              Boolean(props.workspaceBadge))
          ? {
              aiChip: {
                label: builtInAiChipLabel(
                  sessionAi,
                  snapshot.config.modelSelection?.modelId ?? snapshot.config.model,
                  props.modelSelectionView,
                ),
                capabilitiesSummary: aiCapabilitySummary(sessionAi.capabilities),
                limits: aiLimits(sessionAi.capabilities),
              },
            }
          : {})}
      {...(snapshot?.config.externalAgent?.idleCompactionMode &&
      typeof snapshot.config.externalAgent.lastPromptAt === "number"
        ? {
            idleCompaction: (
              <IdleExternalAgentCompactChip
                mode={snapshot.config.externalAgent.idleCompactionMode}
                lastPromptAt={snapshot.config.externalAgent.lastPromptAt}
                lastTurnEndedAt={snapshot.config.externalAgent.lastTurnEndedAt}
                compactionHandledForPromptAt={
                  snapshot.config.externalAgent.compactionHandledForPromptAt
                }
                isIdle={
                  snapshot.control.phase !== "running" && snapshot.control.phase !== "prewarming"
                }
                onCompact={props.requestCompact}
                onKeep={props.keepForPrompt}
              />
            ),
          }
        : {})}
      {...(props.taskLoopChipVisible && props.taskLoop && props.taskLoopService
        ? { loopChip: <TaskLoopChip service={props.taskLoopService} loop={props.taskLoop} /> }
        : {})}
      {...(props.hasSplitOrPaneHeader && props.branchPullRequestMenu
        ? { pullRequestMenu: props.branchPullRequestMenu }
        : {})}
    />
  );
}
