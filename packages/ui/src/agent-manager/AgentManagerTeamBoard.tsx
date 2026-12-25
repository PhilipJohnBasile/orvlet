// Team board section of the Agent Manager (specs/agent-teams.md, "Team board"): the cards of a
// local project's board with their assignee and last hand-off; the user adds cards, assigns them
// and moves them between columns. The Local Host serves the board; this view keeps only the last
// snapshot it read and re-reads it every few seconds while it is shown.
import { useCallback, useEffect, useMemo, useState } from "react";
import { UsersIcon, RefreshCw } from "lucide-react";
import type { ITeamBoardService, TeamBoardUserChange } from "@orvlet/services";
import type { TeamBoardSnapshot, TeamCard, TeamCardStatus } from "@orvlet/shared/team-board";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { ToolbarIconButton } from "@/ToolbarIconButton.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { TeamGoalTree, TeamTopologyGraph } from "@/agent-manager/AgentManagerTeamViews.js";
import { logger } from "@/logger.js";
import {
  TEAM_BOARD_COLUMNS,
  teamBoardColumns,
  teamBoardSummaryText,
  teamElectionText,
  teamCardAssigneeText,
  teamBoardProjectKey,
  teamCardLastHandoffText,
  teamBoardStalls,
  teamCardStall,
  teamCardStallText,
  type TeamBoardProject,
} from "@/agent-manager/teamBoardModel.js";

const REFRESH_MS = 3000;

type TeamBoardView = "board" | "tree" | "topology";
const VIEWS: ReadonlyArray<{ id: TeamBoardView; label: string }> = [
  { id: "board", label: "Cards" },
  { id: "tree", label: "Goal tree" },
  { id: "topology", label: "Topology" },
];

function useTeamBoard(service: ITeamBoardService | null, project: TeamBoardProject | null) {
  const workspacePath = project?.workspacePath ?? null;
  const workspaceIdentity = project?.workspaceIdentity;
  const [board, setBoard] = useState<TeamBoardSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!service || !workspacePath) return;
    try {
      setBoard(await service.getTeamBoard({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }));
      setError(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[team-board] could not read the board", { error: message });
      setError(message);
    }
  }, [service, workspaceIdentity, workspacePath]);
  useEffect(() => {
    setBoard(null);
    if (!service || !workspacePath) return;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh, service, workspacePath]);
  return { board, setBoard, error, refresh };
}

function TeamCardItem({
  card,
  allCards,
  onChange,
  pending,
}: {
  card: TeamCard;
  allCards: readonly TeamCard[];
  onChange: (change: TeamBoardUserChange) => void;
  pending: boolean;
}) {
  const [assignee, setAssignee] = useState(card.assignee ?? "");
  useEffect(() => setAssignee(card.assignee ?? ""), [card.assignee]);
  const handoff = teamCardLastHandoffText(card);
  const stall = teamCardStall(card, allCards, Date.now());
  return (
    <li className="flex flex-col gap-1.5 rounded-lg border border-border px-2 py-1.5" data-testid="team-board-card">
      <span className="text-ui-base font-medium text-foreground">{card.title}</span>
      {card.detail ? <span className="line-clamp-2 text-ui-sm text-foreground-subtle">{card.detail}</span> : null}
      <span className="text-ui-sm text-foreground-subtle">{teamCardAssigneeText(card)}</span>
      {handoff ? <span className="line-clamp-2 text-ui-sm text-foreground-subtlest">Hand-off {handoff}</span> : null}
      {stall ? (
        <span className="text-ui-sm text-destructive" data-testid="team-board-card-stall">
          {teamCardStallText(stall)}
        </span>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <Select
          value={card.status}
          disabled={pending}
          onValueChange={(value) =>
            onChange({ kind: "status", cardId: card.id, revision: card.revision, status: value as TeamCardStatus })
          }
        >
          <SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={`Column of ${card.title}`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TEAM_BOARD_COLUMNS.map((column) => (
              <SelectItem key={column.status} value={column.status}>
                {column.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <form
          className="flex min-w-0 items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            const next = assignee.trim();
            onChange({ kind: "assign", cardId: card.id, revision: card.revision, assignee: next || null });
          }}
        >
          <Input
            size="sm"
            className="w-28"
            value={assignee}
            placeholder="Teammate"
            aria-label={`Teammate for ${card.title}`}
            onChange={(event) => setAssignee(event.target.value)}
          />
          <Button type="submit" variant="ghost" size="sm" disabled={pending || assignee.trim() === (card.assignee ?? "")}>
            Assign
          </Button>
        </form>
      </div>
    </li>
  );
}

export function AgentManagerTeamBoard({ projects }: { projects: readonly TeamBoardProject[] }) {
  const service = useOptionalBaseWorkspaceServices()?.teamBoardService ?? null;
  return <TeamBoardPanel service={service} projects={projects} />;
}

/** The board of one of the given local projects, read from and written through `service`. */
export function TeamBoardPanel({
  service,
  projects,
}: {
  service: ITeamBoardService | null;
  projects: readonly TeamBoardProject[];
}) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected = useMemo(
    () => projects.find((project) => teamBoardProjectKey(project) === selectedKey) ?? projects[0] ?? null,
    [projects, selectedKey],
  );
  const workspacePath = selected?.workspacePath ?? null;
  const workspaceIdentity = selected?.workspaceIdentity;
  const { board, setBoard, error, refresh } = useTeamBoard(service, selected);
  const [title, setTitle] = useState("");
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<TeamBoardView>("board");
  const columns = useMemo(() => teamBoardColumns(board), [board]);

  const change = useCallback(
    async (next: TeamBoardUserChange) => {
      if (!service || !workspacePath) return false;
      setPending(true);
      try {
        const result = await service.changeTeamBoard({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          change: next,
        });
        setBoard(result.board);
        setNotice(result.ok ? null : result.message);
        return result.ok;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[team-board] change failed", { error: message });
        setNotice(message);
        return false;
      } finally {
        setPending(false);
      }
    },
    [service, setBoard, workspaceIdentity, workspacePath],
  );

  const [composerOpen, setComposerOpen] = useState(false);
  if (!service || projects.length === 0) return null;
  const totalCards = columns.reduce((sum, column) => sum + column.cards.length, 0);
  const showBoardControls = totalCards > 0 || composerOpen;
  return (
    <section aria-label="Team board" data-testid="agent-manager-team-board" className="flex flex-col gap-2 border-t border-border/60 pt-3">
      <div className="flex min-w-0 items-center gap-2 py-0.5">
        <UsersIcon aria-hidden className="size-4 shrink-0 text-foreground-subtle" />
        <h2 className="text-ui-lg font-medium text-foreground">Team board</h2>
        <span className="min-w-0 truncate text-ui-sm text-foreground-subtlest">{teamBoardSummaryText(board)}</span>
        {projects.length > 1 ? (
          <Select value={selected ? teamBoardProjectKey(selected) : ""} onValueChange={setSelectedKey}>
            <SelectTrigger size="sm" className="ml-auto h-7 text-ui-sm" aria-label="Project of the team board">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {projects.map((project) => (
                <SelectItem key={teamBoardProjectKey(project)} value={teamBoardProjectKey(project)}>
                  {project.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {totalCards === 0 && !composerOpen ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={projects.length > 1 ? "" : "ml-auto"}
            onClick={() => setComposerOpen(true)}
          >
            Add card
          </Button>
        ) : null}
        <ToolbarIconButton
          label="Refresh team board"
          icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
          size="icon-sm"
          className={projects.length > 1 || (totalCards === 0 && !composerOpen) ? "" : "ml-auto"}
          onClick={() => void refresh()}
        />
      </div>
      {teamElectionText(board) ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="team-board-election" title="Only the task that ran the election uses it, and TeamDispatch asks you before workers run on the executor. Only you switch a task's model.">
          {teamElectionText(board)}
        </p>
      ) : null}
      {totalCards > 0 ? (
        <div role="group" aria-label="Team board view" className="flex gap-1">
          {VIEWS.map((entry) => (
            <Button
              key={entry.id}
              type="button"
              size="sm"
              variant={view === entry.id ? "secondary" : "ghost"}
              aria-pressed={view === entry.id}
              onClick={() => setView(entry.id)}
            >
              {entry.label}
            </Button>
          ))}
        </div>
      ) : null}
      {showBoardControls ? (
        <form
          className="flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            const text = title.trim();
            if (!text) return;
            void change({ kind: "add", title: text }).then((ok) => {
              if (ok) setTitle("");
            });
          }}
        >
          <Input
            size="sm"
            value={title}
            maxLength={200}
            placeholder="New card"
            aria-label="Title of a new team board card"
            onChange={(event) => setTitle(event.target.value)}
          />
          <Button type="submit" variant="outline" size="sm" disabled={pending || !title.trim()}>
            Add card
          </Button>
        </form>
      ) : null}
      {notice ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="px-2 text-ui-sm text-destructive">
          Could not read the team board: {error}
        </p>
      ) : null}
      {teamBoardStalls(board, Date.now()).length > 0 ? (
        <p role="status" className="px-2 text-ui-sm text-destructive" data-testid="team-board-stalls">
          {teamBoardStalls(board, Date.now()).length} stalled for over 30 minutes. Each card below says what would unblock it.
        </p>
      ) : null}
      {totalCards > 0 && view === "tree" ? <TeamGoalTree board={board} /> : null}
      {totalCards > 0 && view === "topology" ? <TeamTopologyGraph board={board} /> : null}
      {totalCards > 0 ? (
        <div className={view === "board" ? "grid grid-cols-1 gap-2 px-2 sm:grid-cols-2 xl:grid-cols-4" : "hidden"}>
          {columns.map((column) => (
            <div key={column.status} className="flex min-w-0 flex-col gap-1.5" data-testid={`team-board-column-${column.status}`}>
              <h3 className="text-ui-sm font-medium text-foreground-subtle">
                {column.label} · {column.cards.length}
              </h3>
              {column.cards.length === 0 ? (
                <p className="text-ui-sm text-foreground-subtlest">No tasks</p>
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {column.cards.map((card) => (
                    <TeamCardItem key={card.id} card={card} allCards={board?.cards ?? []} pending={pending} onChange={(next) => void change(next)} />
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
