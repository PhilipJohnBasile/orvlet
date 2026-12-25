// Agent Manager board (specs/agent-manager.md "Board"): seven columns of cards derived from the same
// entries as the List. Keyboard handling lives in the view; this component renders, keeps the
// roving focus on the selected card and reports pointer selection and the one real drop (Done).
import { memo, useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type Ref } from "react";
import { CheckCircle2Icon, GitBranch, GitCompareArrowsIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  canDropAgentBoardCard,
  isAgentBoardCardDraggable,
  type AgentBoardCard,
  type AgentBoardColumn,
} from "@/agent-manager/agentBoardModel.js";
import {
  agentBoardAttemptText,
  agentBoardCardLabel,
  agentBoardColumnLabel,
  agentBoardColumnName,
} from "@/agent-manager/agentBoardText.js";
import { agentBoardStuck } from "@/agent-manager/agentBoardStuck.js";
import { formatAgentManagerDuration, isLiveAgentManagerStatus, type AgentManagerEntry } from "@/agent-manager/agentManagerModel.js";
import { agentManagerOptionId, AgentManagerStatusIcon } from "@/agent-manager/AgentManagerList.js";
import {
  agentManagerElapsedText,
  agentManagerModelText,
  agentManagerStatusLabel,
  agentManagerTitle,
  type AgentManagerFormat,
} from "@/agent-manager/agentManagerText.js";
import { PullRequestWatchStatusBadge } from "@/pull-request-watch/PullRequestWatchBadge.js";

const DRAG_TYPE = "application/x-orvlet-agent-card";
const MINUTE_MS = 60_000;
const FINE_CLOCK_MS = 2 * MINUTE_MS;

interface CardProps {
  card: AgentBoardCard;
  selected: boolean;
  draggable: boolean;
  /** Live cards get the one-second clock; settled cards a clock that moves once a minute. */
  now: number;
  format: AgentManagerFormat;
  posInSet: number;
  setSize: number;
  onSelect: (key: string) => void;
  onOpen: (entry: AgentManagerEntry) => void;
  onDragStart: (card: AgentBoardCard) => void;
  onDragEnd: () => void;
}

function BoardCardView({
  card,
  selected,
  draggable,
  now,
  format,
  posInSet,
  setSize,
  onSelect,
  onOpen,
  onDragStart,
  onDragEnd,
}: CardProps) {
  const { entry } = card;
  const waiting = entry.status === "approval" || entry.status === "question";
  const model = agentManagerModelText(entry);
  const stuck = agentBoardStuck(entry, now);
  const handleDragStart = (event: DragEvent<HTMLDivElement>) => {
    if (!draggable) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(DRAG_TYPE, entry.key);
    onDragStart(card);
  };
  return (
    <div
      role="option"
      id={agentManagerOptionId(entry.key)}
      aria-selected={selected}
      aria-posinset={posInSet}
      aria-setsize={setSize}
      aria-label={agentBoardCardLabel(format, card, now)}
      aria-description={draggable ? format("agentManager.board.draggable") : undefined}
      tabIndex={selected ? 0 : -1}
      draggable={draggable}
      data-testid="agent-board-card"
      data-status={entry.status}
      data-column={card.column}
      onClick={() => onSelect(entry.key)}
      onFocus={() => {
        if (!selected) onSelect(entry.key);
      }}
      onDoubleClick={() => onOpen(entry)}
      onDragStart={handleDragStart}
      onDragEnd={onDragEnd}
      className={cn(
        "flex cursor-default flex-col gap-1 rounded-xl border px-3 py-2 outline-none [contain-intrinsic-size:auto_88px] [content-visibility:auto] focus-visible:outline-2 focus-visible:outline-ring",
        selected
          ? "border-border-hover bg-card-selected"
          : "border-card-border bg-card hover:bg-surface-hover",
        draggable && "cursor-grab",
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <span className="pt-0.5">
          <AgentManagerStatusIcon status={entry.status} />
        </span>
        <span className="min-w-0 flex-1 text-ui-base font-medium break-words text-foreground [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2] overflow-hidden">
          {agentManagerTitle(format, entry)}
        </span>
      </div>
      {(() => {
        const statusLabel = agentManagerStatusLabel(format, entry.status);
        const showStatus = statusLabel.toLowerCase() !== agentBoardColumnName(format, card.column).toLowerCase();
        if (!showStatus && !card.completed && !card.pullRequest) return null;
        return (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-sm text-foreground-subtle">
            {showStatus ? (
              <span
                className={cn(
                  "shrink-0 text-ui-xs font-medium",
                  waiting
                    ? "text-interaction-confirmation-foreground"
                    : entry.status === "failed"
                      ? "text-destructive"
                      : entry.status === "done"
                        ? "text-success"
                        : entry.status === "running"
                          ? "text-brand"
                          : "text-foreground-subtle",
                )}
              >
                {statusLabel}
              </span>
            ) : null}
            {card.completed ? (
              <span className="inline-flex items-center gap-1 text-ui-xs text-success">
                <CheckCircle2Icon aria-hidden className="size-3.5" />
                {format("agentManager.board.completed")}
              </span>
            ) : null}
            {card.pullRequest ? <PullRequestWatchStatusBadge view={card.pullRequest} /> : null}
          </div>
        );
      })()}
      <div className="flex min-w-0 items-center gap-1.5 text-ui-sm text-foreground-subtle">
        <span className="min-w-0 truncate">{card.projectLabel}</span>
        {card.isRemote ? (
          <span className="shrink-0 rounded-md bg-tag px-1.5 text-ui-xs">{format("agentManager.project.remote")}</span>
        ) : null}
      </div>
      {entry.branch ? (
        <div className="flex min-w-0 items-center gap-1 text-ui-xs text-foreground-subtlest">
          <GitBranch aria-hidden className="size-3 shrink-0" />
          <span className="truncate font-mono">{entry.branch}</span>
        </div>
      ) : null}
      {card.attempt ? (
        <div className="flex min-w-0 items-center gap-1 text-ui-xs text-foreground-subtle">
          <GitCompareArrowsIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{agentBoardAttemptText(format, card.attempt)}</span>
        </div>
      ) : null}
      {stuck ? (
        <div className="flex min-w-0 flex-col gap-0.5 rounded-md bg-warning/10 px-1.5 py-1 text-ui-xs text-warning" data-testid="agent-board-stuck">
          <span className="font-medium">{format("agentManager.board.stuck", { duration: formatAgentManagerDuration(now - entry.since) })}</span>
          <span className="text-foreground-subtle">{stuck.kind === "question" ? format("agentManager.board.stuck.question") : stuck.tool ? format("agentManager.board.stuck.approvalTool", { tool: stuck.tool }) : format("agentManager.board.stuck.approval")}</span>
        </div>
      ) : null}
      <div className="flex min-w-0 flex-col gap-0.5 text-ui-sm text-foreground-subtle">
        {model ? (() => {
          const sepIndex = model.indexOf(" · ");
          if (sepIndex > 0) {
            return (
              <span className="min-w-0 truncate" title={entry.model}>
                <span className="font-sans text-foreground-subtle">{model.slice(0, sepIndex)} · </span>
                <span className="font-mono text-foreground">{model.slice(sepIndex + 3)}</span>
              </span>
            );
          }
          return (
            <span className="min-w-0 truncate font-mono text-foreground-subtle" title={entry.model}>
              {model}
            </span>
          );
        })() : null}
        <span className="shrink-0 tabular-nums text-foreground-subtlest">{agentManagerElapsedText(format, entry, now)}</span>
      </div>
    </div>
  );
}

const BoardCard = memo(
  BoardCardView,
  (previous, next) =>
    previous.card.signature === next.card.signature &&
    previous.selected === next.selected &&
    previous.draggable === next.draggable &&
    previous.now === next.now &&
    previous.posInSet === next.posInSet &&
    previous.setSize === next.setSize &&
    previous.format === next.format &&
    previous.onSelect === next.onSelect &&
    previous.onOpen === next.onOpen &&
    previous.onDragStart === next.onDragStart &&
    previous.onDragEnd === next.onDragEnd,
);

export function AgentManagerBoard({
  columns,
  selectedKey,
  format,
  now,
  boardRef,
  onSelect,
  onOpen,
  onKeyDown,
  onMarkCompleted,
}: {
  columns: readonly AgentBoardColumn[];
  selectedKey: string | null;
  format: AgentManagerFormat;
  now: number;
  boardRef: Ref<HTMLDivElement>;
  onSelect: (key: string) => void;
  onOpen: (entry: AgentManagerEntry) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onMarkCompleted: (entry: AgentManagerEntry) => void;
}) {
  const [dragging, setDragging] = useState<AgentBoardCard | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Whether keyboard focus is on the board; survives the focused card moving to another column.
  const focusWithinRef = useRef(false);
  const minuteNow = Math.floor(now / MINUTE_MS) * MINUTE_MS;
  const hasSelection = selectedKey !== null && columns.some((column) => column.cards.some((card) => card.entry.key === selectedKey));
  const firstKey = columns.find((column) => column.cards.length > 0)?.cards[0]?.entry.key ?? null;
  const tabStopKey = hasSelection ? selectedKey : firstKey;
  const tabStopColumn = tabStopKey
    ? columns.find((column) => column.cards.some((card) => card.entry.key === tabStopKey))?.id
    : undefined;

  // Keep real focus on the selected card while the board has focus (roving tabindex), also when the
  // card moved to another column and was mounted again.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !tabStopKey) return;
    const active = document.activeElement;
    const focusLost = !active || active === document.body;
    if (!container.contains(active) && !(focusWithinRef.current && focusLost)) return;
    const element = document.getElementById(agentManagerOptionId(tabStopKey));
    if (element && element !== document.activeElement) element.focus({ preventScroll: false });
    element?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tabStopColumn, tabStopKey]);

  // A visible fade at the right edge while columns are scrolled out of view, so no column looks cut off.
  const [moreToRight, setMoreToRight] = useState(false);
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const update = () => setMoreToRight(container.scrollLeft + container.clientWidth < container.scrollWidth - 4);
    update();
    container.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(container);
    return () => {
      container.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [columns.length]);

  const handleDragStart = useRef((card: AgentBoardCard) => setDragging(card)).current;
  const handleDragEnd = useRef(() => {
    setDragging(null);
    setDropActive(false);
  }).current;

  const setRefs = (element: HTMLDivElement | null) => {
    containerRef.current = element;
    if (typeof boardRef === "function") boardRef(element);
    else if (boardRef) (boardRef as { current: HTMLDivElement | null }).current = element;
  };

  const [showEmptyColumns, setShowEmptyColumns] = useState(false);
  const populatedColumns = columns.filter((column) => column.cards.length > 0);
  const visibleColumns =
    showEmptyColumns || populatedColumns.length === 0
      ? columns
      : columns.filter((column) => column.cards.length > 0 || (dragging !== null && column.id === "done"));
  const hiddenEmptyColumns =
    showEmptyColumns || populatedColumns.length === 0
      ? []
      : columns.filter((column) => column.cards.length === 0 && !(dragging !== null && column.id === "done"));

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
    <div
      ref={setRefs}
      role="group"
      aria-label={format("agentManager.board.label")}
      data-testid="agent-board"
      onKeyDown={onKeyDown}
      onFocusCapture={() => {
        focusWithinRef.current = true;
      }}
      onBlurCapture={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && !event.currentTarget.contains(next)) focusWithinRef.current = false;
      }}
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-y-auto pb-4"
    >
      <div
        className={cn(
          "grid min-w-0 content-start items-start gap-x-5 gap-y-6",
          visibleColumns.length === 1
            ? "grid-cols-1"
            : "grid-cols-[repeat(auto-fill,minmax(220px,1fr))]",
        )}
      >
      {visibleColumns.map((column) => {
        const headingId = `agent-board-column-${column.id}`;
        const droppable = column.id === "done" && dragging !== null && canDropAgentBoardCard(dragging, "done");
        return (
          <section
            key={column.id}
            aria-labelledby={headingId}
            data-testid={`agent-board-column-${column.id}`}
            onDragOver={droppable ? (event) => {
              if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              if (!dropActive) setDropActive(true);
            } : undefined}
            onDragLeave={droppable ? () => setDropActive(false) : undefined}
            onDrop={droppable ? (event) => {
              event.preventDefault();
              const card = dragging;
              handleDragEnd();
              if (card && event.dataTransfer.getData(DRAG_TYPE) === card.entry.key) onMarkCompleted(card.entry);
            } : undefined}
            className={cn(
              "flex min-w-0 flex-col gap-2.5 self-start",
              droppable && "rounded-xl p-1.5 outline-2 outline-dashed outline-border",
              droppable && dropActive && "outline-ring",
            )}
          >
            <h2
              id={headingId}
              className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border/75 bg-background/95 pb-2 text-ui-sm font-medium text-foreground-subtle backdrop-blur-sm"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                {column.id === "done" ? (
                  <CheckCircle2Icon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                ) : null}
                <span className="min-w-0 truncate">{agentBoardColumnName(format, column.id)}</span>
              </span>
              <span className={cn("shrink-0 text-ui-xs tabular-nums", column.cards.length > 0 ? "font-medium text-foreground" : "text-foreground-subtlest")}>
                {column.cards.length}
              </span>
            </h2>
            {droppable ? <p className="text-ui-sm text-foreground-subtle">{format("agentManager.board.dropToComplete")}</p> : null}
            {column.cards.length > 0 ? (
              <div role="listbox" aria-label={agentBoardColumnLabel(format, column.id, column.cards.length)} data-testid="agent-board-list" className={cn("flex flex-col gap-2", visibleColumns.length === 1 && "max-w-sm")}>
                {column.cards.map((card, index) => {
                  const fine = isLiveAgentManagerStatus(card.entry.status) || now - card.entry.since < FINE_CLOCK_MS;
                  return (
                    <BoardCard
                      key={card.entry.key}
                      card={card}
                      selected={card.entry.key === tabStopKey}
                      draggable={isAgentBoardCardDraggable(card)}
                      now={fine ? now : minuteNow}
                      format={format}
                      posInSet={index + 1}
                      setSize={column.cards.length}
                      onSelect={onSelect}
                      onOpen={onOpen}
                      onDragStart={handleDragStart}
                      onDragEnd={handleDragEnd}
                    />
                  );
                })}
              </div>
            ) : (
              <p className="py-1 text-ui-sm text-foreground-subtlest">{format("agentManager.board.emptyColumn")}</p>
            )}
          </section>
        );
      })}
      </div>
      {hiddenEmptyColumns.length > 0 || (showEmptyColumns && populatedColumns.length > 0 && populatedColumns.length < columns.length) ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/75 pt-3 text-ui-sm text-foreground-subtle">
          <span className="min-w-0 truncate">
            {hiddenEmptyColumns.length > 0
              ? `Empty stages: ${hiddenEmptyColumns.map((col) => agentBoardColumnName(format, col.id)).join(" · ")}`
              : "Showing all stages"}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowEmptyColumns((open) => !open)}
            className="shrink-0 text-ui-sm"
          >
            {showEmptyColumns ? "Hide empty stages" : "Show all stages"}
          </Button>
        </div>
      ) : null}
    </div>
    {moreToRight ? (
      <div aria-hidden="true" data-testid="agent-board-fade" className="pointer-events-none absolute inset-y-0 right-0 w-12 bg-gradient-to-l from-background to-transparent" />
    ) : null}
    </div>
  );
}
