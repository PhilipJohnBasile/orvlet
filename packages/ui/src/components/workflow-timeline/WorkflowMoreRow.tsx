import type { CSSProperties } from "react";
import { ArrowUpRightIcon, ChevronDownIcon, CircleXIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { laneDisplayName } from "@/components/workflow-graph/lane-name.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { RosterCounts, RosterMore } from "./roster-model.js";
import type { TimelinePill } from "./timeline-model.js";
import { LaneGlyph } from "./WorkflowAgentPill.js";
import { RosterTally } from "./WorkflowRosterParts.js";

/**
 * The "and N more" row: the card list station
 * the sixth after the first five pills — same height, same base color, same inner spacing, same corner radius, same hover grammar
 * (the most important three, the expression of its own state), `and N more`; a red chip hidden on failure `✕ N`, standing in the hole ↗.
 *
 * It is a door, not a state: click to open the run side panel, fall to this station, open the list (`onOpen` received by the card as `onSelectStation`).
 * There is no status mark, so the ↗ not waiting for a hover is correct (the empty slope reads "there's nothing") span.
 *
 * The same element on the side is **the door** (`door` present: in the shell, the shell changes to the bottom, and it opens there).
 * Closing the number row with the rest (on failure the red stays in the number row, no longer hanging the other `✕ N`); moved to the list of times
 * the group head; this row keeps only a number, the base lifted one level, the name turned off.
 */
export function WorkflowMoreRow({
  door,
  enterDelayMs,
  more,
  onOpen,
}: {
  more: RosterMore;
  /** Delayed entry (along with the pill dropped after landing); if absent, immediate. */
  enterDelayMs?: number;
  /** Present means a full-width button (the presence of a reboot is the gate's control). */
  onOpen?: () => void;
  /** The gate's form (side panel): the open-state count together with the rest. If absent, the line on the card (↗ and permanent). */
  door?: { open: boolean; tally: RosterCounts };
}) {
  const { intl } = useOrvletIntl();
  const format = intl.formatMessage.bind(intl);
  const nameOf = (pill: TimelinePill) => pill.runtimeName ?? laneDisplayName(pill.lane, format);
  const label = format(
    { id: "chat.toolCall.workflow.timeline.roster.more" },
    { count: more.count },
  );
  const title = format(
    {
      id:
        door === undefined
          ? "chat.toolCall.workflow.timeline.roster.moreTitle"
          : door.open
            ? "chat.toolCall.workflow.timeline.roster.door.fold"
            : "chat.toolCall.workflow.timeline.roster.door.list",
    },
    { count: more.count },
  );
  // The same entry discipline as the pill: delayed on entry, then fill.
  const style =
    enterDelayMs === undefined || enterDelayMs <= 0
      ? undefined
      : ({ animationDelay: `${enterDelayMs}ms`, animationFillMode: "backwards" } as CSSProperties);
  const Root = onOpen === undefined ? "span" : "button";
  return (
    <Root
      aria-label={title}
      aria-expanded={door?.open}
      className={cn(
        "wf-pill wf-agent-pill wf-more-row wf-arrive flex h-8 min-w-0 items-center gap-2 rounded-full pl-2 pr-2.5 text-ui-sm",
        door?.open === true ? "bg-surface-hover" : "bg-surface",
        onOpen !== undefined &&
          "wf-pill-open cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
      )}
      data-door={door === undefined ? undefined : door.open ? "open" : "closed"}
      data-more-count={more.count}
      data-testid="workflow-roster-more-row"
      onClick={onOpen}
      style={style}
      title={title}
      {...(onOpen === undefined ? {} : { type: "button" as const })}
    >
      <span className="wf-more-deck flex shrink-0 items-center" data-testid="workflow-more-deck">
        {more.deck.map((pill) => (
          <LaneGlyph
            className="wf-more-face size-4 shrink-0 text-foreground-subtle"
            key={pill.key}
            avatarIndex={pill.avatarIndex}
            laneClass={pill.laneClass}
            name={nameOf(pill)}
            status={pill.status}
          />
        ))}
      </span>
      <span
        className={cn(
          "wf-pill-name min-w-0 flex-1 truncate",
          door?.open === true ? "text-foreground" : "text-foreground-subtle",
        )}
      >
        {label}
      </span>
      {door === undefined ? null : door.open ? null : (
        <RosterTally className="mr-0.5 shrink-0" counts={door.tally} />
      )}
      {door !== undefined || more.failed === 0 ? null : (
        <span
          className="flex shrink-0 items-center gap-[3px] font-mono text-ui-xs tabular-nums text-destructive"
          data-testid="workflow-more-failed"
          title={format(
            { id: "chat.toolCall.workflow.timeline.roster.failed" },
            { count: more.failed },
          )}
        >
          <CircleXIcon aria-hidden className="size-2.5" />
          <span className="font-medium">{more.failed}</span>
        </span>
      )}
      <span
        className="wf-pill-tail grid size-3.5 shrink-0 place-items-center"
        data-testid="workflow-pill-tail"
      >
        {door === undefined ? (
          <span
            aria-hidden
            className="wf-pill-go wf-pill-go-rest flex size-3.5 items-center justify-center text-foreground-subtlest"
            data-testid="workflow-more-open"
          >
            <ArrowUpRightIcon className="size-3.5" />
          </span>
        ) : (
          <span
            aria-hidden
            className={cn(
              "wf-pill-go wf-pill-go-rest flex size-3.5 items-center justify-center text-foreground-subtlest transition-transform",
              door.open && "rotate-180",
            )}
            data-testid="workflow-more-chevron"
          >
            <ChevronDownIcon className="size-3.5" />
          </span>
        )}
      </span>
    </Root>
  );
}
