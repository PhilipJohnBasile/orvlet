// Agent Manager board text (specs/agent-manager.md "Board"): column names and card labels. Pure;
// the caller passes the window's message formatter.
import type { PullRequestWatchView } from "@orvlet/shared";
import type { AgentBoardAttempt, AgentBoardCard, AgentBoardColumnId } from "@/agent-manager/agentBoardModel.js";
import { agentManagerAccessibleLabel, type AgentManagerFormat } from "@/agent-manager/agentManagerText.js";
import { describePullRequestWatch } from "@/pull-request-watch/PullRequestWatchBadge.js";

export function agentBoardColumnName(format: AgentManagerFormat, column: AgentBoardColumnId): string {
  return format(`agentManager.board.column.${column}`);
}

export function agentBoardColumnLabel(format: AgentManagerFormat, column: AgentBoardColumnId, count: number): string {
  const name = agentBoardColumnName(format, column);
  return count === 1
    ? format("agentManager.board.columnLabelOne", { column: name })
    : format("agentManager.board.columnLabel", { column: name, count });
}

export function agentBoardPullRequestText(format: AgentManagerFormat, view: PullRequestWatchView): string {
  return format("agentManager.board.pullRequest", { number: view.number, status: describePullRequestWatch(view).label });
}

export function agentBoardAttemptText(format: AgentManagerFormat, attempt: AgentBoardAttempt): string {
  return format("agentManager.board.attempt", {
    index: attempt.index,
    count: attempt.count,
    title: attempt.setTitle,
  });
}

/** The card's accessible name: the List's label, then pull request, attempt, completion and column. */
export function agentBoardCardLabel(format: AgentManagerFormat, card: AgentBoardCard, now: number): string {
  const project = card.isRemote
    ? `${card.projectLabel}, ${format("agentManager.project.remote")}`
    : card.projectLabel;
  return [
    agentManagerAccessibleLabel(format, card.entry, project, now),
    card.pullRequest ? agentBoardPullRequestText(format, card.pullRequest) : null,
    card.attempt ? agentBoardAttemptText(format, card.attempt) : null,
    card.completed ? format("agentManager.board.completed") : null,
    format("agentManager.board.inColumn", { column: agentBoardColumnName(format, card.column) }),
  ]
    .filter((part): part is string => Boolean(part))
    .join(", ");
}
