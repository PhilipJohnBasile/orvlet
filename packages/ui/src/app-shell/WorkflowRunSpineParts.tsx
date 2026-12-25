// ============================================================
// Rear parts of the spine
// ============================================================
// extracted from WorkflowRunPhaseList.tsx (max-lines 400): the list carrying the deploy-state documents, the issue attributes and the pill connections,
// This file contains four purely presentational pieces: the track segment, the light, the head-image strip on the sliding thread, and the rings.

import { useId, type CSSProperties } from "react";
import { Repeat2Icon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { STATUS_DOT } from "@/components/workflow-graph/run-status-presentation.js";
import type { StepRunStatus } from "@/components/workflow-graph/types.js";
import type {
  TimelineInk,
  TimelinePill,
  TimelineStation,
} from "@/components/workflow-timeline/timeline-model.js";
import { LaneGlyph, agentColor } from "@/components/workflow-timeline/WorkflowAgentPill.js";
import { MarchLight } from "@/components/workflow-timeline/WorkflowMarchLight.js";
import type { SpineSection } from "@/app-shell/workflowRunSpine.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** At most a few head images on the slopes; the rest in `+n`. */
const CLUSTER_MAX = 3;

/** The trail's center line; the main line at 21, each branch 12px to the right (`workflowRunSpine.ts`). */
const TRACK_X = 21;
const TRACK_GAP = 12;

/**
 * The trail between two neighboring stops is split into two halves: the
 * previous stop from bottom to top, the next stop from top to bottom —
 * both are the same color, taking on the boundary of the segment / it is
 * short and negligible.
 *
 * There is a third kind: `full` passes the whole segment (the main track passes the branch station, the branch track passes the other station); `from` / `to` split it
 * with the curve, offset by 13px. The trail's x for t > 0 is in an inline style — it is computed, Tailwind cannot create this class.
 *
 * The march (`march`) is a 1.5px **lit** rail, static: it means the control flow has passed that side; the motion is left to
 * the light running. Brightness increases along the direction of control
 * flow — `data-rail-position` is the style selected incrementally; both
 * sides must be taken into account
 * as follows: `below` (the second half of the previous segment) from transparent to 70 percent warning color, `above` (the first half of the segment) runs from seven percent to full,
 * always lit; `full` is 70 percent.
 */
function SpineRail({
  from,
  ink,
  position,
  to,
  track = 0,
}: {
  ink: TimelineInk;
  position: "above" | "below" | "full";
  track?: number;
  from?: number;
  to?: number;
}) {
  const style: CSSProperties = {};
  if (track > 0)
    style.left = (ink === "march" ? TRACK_X - 0.75 : TRACK_X - 0.5) + TRACK_GAP * track;
  if (from !== undefined) style.top = from;
  if (to !== undefined) style.bottom = to;
  return (
    <span
      aria-hidden
      className={cn(
        "wf-ink absolute rounded-full",
        ink === "march" ? "left-[20.25px] w-[1.5px]" : "left-[20.5px] w-px",
        position === "above" ? "top-0 h-3" : position === "below" ? "bottom-0 top-6" : "inset-y-0",
        ink !== "march" && "bg-foreground-subtlest",
        ink === "march" && "wf-spine-march",
      )}
      data-rail-ink={ink}
      data-rail-position={position}
      data-rail-track={track}
      data-testid="workflow-run-spine-rail"
      style={Object.keys(style).length === 0 ? undefined : style}
    />
  );
}

/**
 * Split / flow curve: the branch rail at the top of the first segment leaves the main trail 13px, at the top of the joining station (or the bottom of the last one)
 * and turns back with its mirrored curve. The light and the thin curve here use the same drawing method (compatible with the curvature); when running the same path they overlap into a bright light
 * (`MarchLight`): from the one that moves with the control flow to the brightest static one. The two ends of the gradient are the drawing's `path` two
 * points (crossing from the top of the main track to the bottom of the branch, in flow order); the trail string is not parsed; `id` uses `useId()`, unique per SVG.
 */
function SpineCurve({
  at,
  ink,
  kind,
  track,
}: {
  kind: "fork" | "merge";
  track: number;
  ink: TimelineInk;
  at: "top" | "bottom";
}) {
  const lightId = useId();
  const x = TRACK_X - 0.5 + TRACK_GAP * track;
  const main = TRACK_X - 0.5;
  const path =
    kind === "fork"
      ? `M${main},0 V1 C${main},8 ${x},5 ${x},13`
      : `M${x},0 C${x},8 ${main},5 ${main},13`;
  const from = kind === "fork" ? { x: main, y: 0 } : { x, y: 0 };
  const to = kind === "fork" ? { x, y: 13 } : { x: main, y: 13 };
  const width = x + 8;
  return (
    <svg
      aria-hidden
      className={cn("absolute left-0", at === "top" ? "top-0" : "bottom-0")}
      data-curve-ink={ink}
      data-curve-track={track}
      data-testid={`workflow-run-spine-${kind}`}
      height={13}
      viewBox={`0 0 ${width} 13`}
      width={width}
    >
      <path
        d={path}
        fill="none"
        stroke="var(--color-foreground-subtlest)"
        strokeLinecap="round"
        strokeWidth={1}
      />
      {ink === "march" ? <MarchLight d={path} from={from} id={lightId} to={to} /> : null}
    </svg>
  );
}

/** Renders spine rail segments and curve junctions for a timeline section. */
export function SpinePieces({ section }: { section: SpineSection }) {
  return (
    <>
      {section.rails.map((rail) => (
        <SpineRail key={`${rail.track}:${rail.position}`} {...rail} />
      ))}
      {section.curves.map((curve) => (
        <SpineCurve key={`${curve.kind}:${curve.track}`} {...curve} />
      ))}
    </>
  );
}

/**
 * Light on the orbit: empty heart = Not here, green = The Red Belt Ring = Failure, Amber is fighting = The light is running and the light on the card
 * The same life (`wf-lamp-running`): The light of light increases the heart rate;`motion-reduce` It only remains light.
 */
export function SpineLamp({ status, track = 0 }: { status: StepRunStatus; track?: number }) {
  return (
    <span
      aria-hidden
      className={cn(
        "wf-lamp absolute left-4 top-[13px] size-2.5 rounded-full",
        STATUS_DOT[status],
        status === "pending" && "bg-background",
        status === "running" && "wf-lamp-running motion-reduce:animate-none",
      )}
      data-lamp={status}
      data-testid="workflow-run-phase-lamp"
      style={track === 0 ? undefined : { left: 16 + TRACK_GAP * track }}
    />
  );
}

/** The head string on the head of the folding section: who is visible at this station; the sub-agent is the numbered tile face, the workspace is the terminal font. */
export function AvatarCluster({
  pills,
  nameOf,
}: {
  pills: readonly TimelinePill[];
  nameOf: (pill: TimelinePill) => string;
}) {
  if (pills.length === 0) return null;
  const shown = pills.slice(0, CLUSTER_MAX);
  const more = pills.length - shown.length;
  return (
    <span className="flex items-center gap-1" data-testid="workflow-run-phase-cluster">
      {shown.map((pill) => {
        const tinted = pill.laneClass === "agent";
        const color = tinted ? agentColor(pill.avatarIndex, nameOf(pill)) : undefined;
        return (
          <span
            className={cn(
              "contents",
              tinted ? "text-[var(--wf-avatar)]" : "text-foreground-subtle",
            )}
            key={pill.key}
            style={color === undefined ? undefined : { ["--wf-avatar" as string]: color }}
            title={nameOf(pill)}
          >
            <LaneGlyph
              className="size-4 shrink-0"
              avatarIndex={pill.avatarIndex}
              laneClass={pill.laneClass}
              name={nameOf(pill)}
              status={pill.status}
            />
          </span>
        );
      })}
      {more > 0 ? (
        <span className="ml-1 font-mono text-ui-xs tabular-nums text-foreground-subtlest">
          +{more}
        </span>
      ) : null}
    </span>
  );
}

/** The Round:`⟳ n`, Only at the two ends of the back and running at least one round (the same rule as on the card). */
export function Rounds({ station }: { station: TimelineStation }) {
  const { intl } = useOrvletIntl();
  if (!station.onLoop || station.rounds === 0) return null;
  return (
    <span
      className="flex items-center gap-[3px]"
      data-testid="workflow-run-phase-rounds"
      title={intl.formatMessage(
        { id: "chat.toolCall.workflow.timeline.rounds" },
        { count: station.rounds },
      )}
    >
      <Repeat2Icon aria-hidden className="size-[11px]" />
      <span>{station.rounds}</span>
    </span>
  );
}
