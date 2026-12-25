import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRightIcon, CircleHelpIcon } from "lucide-react";
import type { WorkflowRunPendingQuestion, WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import { cn } from "@/components/lib/utils.js";
import { laneDisplayName } from "@/components/workflow-graph/lane-name.js";
import { phaseDisplayName } from "@/components/workflow-graph/phase-name.js";
import type { WorkflowCausalityGraphData } from "@/components/workflow-graph/types.js";
import {
  pillActivity,
  type TimelinePill,
  type WorkflowTimelineModel,
} from "@/components/workflow-timeline/timeline-model.js";
import {
  ROSTER_PINS_PANE,
  ROSTER_THRESHOLD,
  pillInstanceKey,
  rosterCounts,
  rosterMore,
  rosterRoll,
  stationRoster,
} from "@/components/workflow-timeline/roster-model.js";
import {
  WorkflowAgentPill,
  type WorkflowAgentPillOpen,
} from "@/components/workflow-timeline/WorkflowAgentPill.js";
import { WorkflowMoreRow } from "@/components/workflow-timeline/WorkflowMoreRow.js";
import { WorkflowRoll } from "@/components/workflow-timeline/WorkflowRoll.js";
import { RosterMeter } from "@/components/workflow-timeline/WorkflowRosterParts.js";
import { WorkflowRunQuestionRow } from "@/app-shell/WorkflowRunQuestionRow.js";
import {
  AvatarCluster,
  Rounds,
  SpineLamp,
  SpinePieces,
} from "@/app-shell/WorkflowRunSpineParts.js";
import { spineSections } from "@/app-shell/workflowRunSpine.js";
import type { WorkflowActorInstance } from "@/app-shell/workflowRunPanel.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/**
 * Run detail page spine: vertical timeline alongside phases.
 * A vertical track runs along the left side with phase indicator nodes. As execution advances
 * through control flow, active phases light up. Participant subagents are displayed to the right
 * of each node using agent pills, and escalated user questions are pinned below the corresponding phase.
 * Repeated executions are consolidated on the node with iteration counters (`⟳ n`).
 *
 * Track layout, node states, and connections use the same timeline model from `buildWorkflowTimeline`.
 * Rails connect adjacent phases in the model.
 *
 * Parallel phases branch off with bezier curves from the start of the branch section, join parallel tracks,
 * and converge before the downstream phase. Rail geometry is calculated in `workflowRunSpine.ts`.
 *
 * Each active phase displays participant avatars (up to 3 plus `+n` overflow badge).
 * Active running phases expand automatically to show progress.
 *
 * Focusing: clicking a phase or question link navigates to and highlights the target phase
 * via `focusPhaseId`.
 */
const QUESTION_TICK_MS = 30_000;
/** Highlight timing: hold for 400 ms, then another 800 ms to return to (`.wf-landed`). */
const LANDING_MS = 1200;

function questionKey(question: WorkflowRunPendingQuestion): string | undefined {
  return question.actorSiteId === undefined || question.actorOrdinal === undefined
    ? undefined
    : `${question.actorSiteId}@${question.actorOrdinal}`;
}

const pillKey = pillInstanceKey;

export const WorkflowRunPhaseList = memo(function WorkflowRunPhaseList({
  graph,
  landing,
  model,
  onOpenActor,
  onOpenWorkspace,
  pendingQuestions,
  run,
}: {
  graph: WorkflowCausalityGraphData;
  model: WorkflowTimelineModel;
  run: WorkflowRunState | undefined;
  pendingQuestions: readonly WorkflowRunPendingQuestion[];
  /** Opened actor transcript tab (there is no session slot to take place — the existence of the rebound itself is the door control. */
  onOpenActor?: (instance: WorkflowActorInstance) => void;
  /** Open the script transcript tab, Fall to this station; the absence is the script line not pointed. */
  onOpenWorkspace?: (phaseId: string) => void;
  /** The fall:`key` Every time it is different (`phaseId@openedAt`), The same station falls again and again. */
  landing?: { phaseId: string; key: string };
}) {
  const { intl } = useOrvletIntl();
  const format = intl.formatMessage.bind(intl);
  // The stations that are operating themselves — two trains can run simultaneously, **every one** is open, not just the right.
  // Remember this group with a stable key id: Projects change identity for each move, but this group is usually unchanged.
  const runningKey = model.stations
    .filter((station) => station.status === "running")
    .map((station) => station.id)
    .join("\u0000");
  const runningIds = useMemo(
    () => (runningKey === "" ? [] : runningKey.split("\u0000")),
    [runningKey],
  );
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(runningIds));
  useEffect(() => {
    setOpen((previous) =>
      runningIds.every((id) => previous.has(id)) ? previous : new Set([...previous, ...runningIds]),
    );
  }, [runningIds]);
  const toggle = useCallback((id: string) => {
    setOpen((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  // Listing stations: open to listing lists, listing the local state, by stations record.
  const [listed, setListed] = useState<ReadonlySet<string>>(() => new Set());
  const toggleListed = useCallback((id: string) => {
    setListed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // Point: Starting + open the door + Brighten; roll after the next submission (the section must start before the nodes can roll).
  // `landed` Press the keyboard (not the point): the same station falls once again, the key changes, rolls and lights again.
  const rootRef = useRef<HTMLDivElement>(null);
  const landedOnceRef = useRef<string | undefined>(undefined);
  const [landed, setLanded] = useState<{ phaseId: string; key: string } | undefined>(undefined);
  useEffect(() => {
    if (landing === undefined || landedOnceRef.current === landing.key) return undefined;
    landedOnceRef.current = landing.key;
    const { phaseId } = landing;
    setOpen((previous) => (previous.has(phaseId) ? previous : new Set([...previous, phaseId])));
    setListed((previous) => (previous.has(phaseId) ? previous : new Set([...previous, phaseId])));
    setLanded(landing);
    const timer = setTimeout(
      () => setLanded((current) => (current?.key === landing.key ? undefined : current)),
      LANDING_MS,
    );
    return () => clearTimeout(timer);
  }, [landing]);
  useEffect(() => {
    if (landed === undefined) return;
    const root = rootRef.current;
    if (root === null) return;
    const section = [...root.querySelectorAll<HTMLElement>("[data-phase-id]")].find(
      (candidate) => candidate.getAttribute("data-phase-id") === landed.phaseId,
    );
    const head = section?.querySelector<HTMLElement>('[data-testid="workflow-run-phase-toggle"]');
    if (head === undefined || head === null || typeof head.scrollIntoView !== "function") return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    head.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
  }, [landed]);

  // Waiting for a long time to go: one waiting for the answer run **Not exactly the incident**. The timer only exists when there is a problem.
  const [now, setNow] = useState(() => Date.now());
  const hasQuestions = pendingQuestions.length > 0;
  useEffect(() => {
    if (!hasQuestions) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), QUESTION_TICK_MS);
    return () => clearInterval(timer);
  }, [hasQuestions]);

  const questionsByInstance = useMemo(() => {
    const byKey = new Map<string, WorkflowRunPendingQuestion[]>();
    for (const question of pendingQuestions) {
      const key = questionKey(question);
      if (key === undefined) continue;
      const list = byKey.get(key) ?? [];
      list.push(question);
      byKey.set(key, list);
    }
    return byKey;
  }, [pendingQuestions]);
  const attachedKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const station of model.stations) {
      for (const pill of station.pills) {
        const key = pillKey(pill);
        if (key !== undefined) keys.add(key);
      }
    }
    return keys;
  }, [model]);
  const orphanQuestions = pendingQuestions.filter((question) => {
    const key = questionKey(question);
    return key === undefined || !attachedKeys.has(key);
  });
  // Each section should be painted with a curve and curve
  // (`workflowRunSpine.ts`): the orbit is **right** — check, not from —
  // within one station, it can be the left end of the double line and the
  // main line.
  const sections = spineSections(model);
  const nameOf = (pill: TimelinePill) => pill.runtimeName ?? laneDisplayName(pill.lane, format);
  const phaseNameOf = (phaseId: string) => {
    const station = model.stations.find((candidate) => candidate.id === phaseId);
    return station === undefined ? phaseId : phaseDisplayName(station.naming, format);
  };

  // Identification of the location: Meeting id There is no place, there is no place tab.
  const openActor = (pill: TimelinePill) => {
    const slot = pill.slot;
    if (onOpenActor === undefined || slot === undefined) return;
    const sessionId = pill.instance?.sessionId;
    onOpenActor({
      ordinal: slot.ordinal,
      ...(sessionId === undefined ? {} : { sessionId }),
      siteId: slot.siteId,
      status:
        pill.status === "running"
          ? "running"
          : pill.status === "done" || pill.status === "failed"
            ? "completed"
            : "waiting",
      ...(pill.runtimeName === undefined ? {} : { name: pill.runtimeName }),
    });
  };

  /** Common props for agent pills (name, status, click handler). */
  const pillProps = (pill: TimelinePill) => {
    const label = nameOf(pill);
    const openable = onOpenActor !== undefined && pill.slot !== undefined;
    // Clicking the transcript button opens the run transcript focused on this phase.
    const workspacePhaseId = onOpenWorkspace === undefined ? undefined : pill.workspace?.phaseId;
    const open: WorkflowAgentPillOpen | undefined = openable
      ? {
          data: {
            "data-agent-key": pillKey(pill) ?? "",
            "data-agent-session-id": pill.instance?.sessionId ?? "",
            "data-agent-status": pill.status ?? "pending",
          },
          label: format({ id: "chat.toolCall.workflow.timeline.openAgent" }, { name: label }),
          onOpen: () => openActor(pill),
          testId: "workflow-run-agent-open",
        }
      : workspacePhaseId !== undefined
        ? {
            data: { "data-phase-id": workspacePhaseId },
            label: format(
              { id: "chat.toolCall.workflow.timeline.openScript" },
              { phase: phaseNameOf(workspacePhaseId) },
            ),
            onOpen: () => onOpenWorkspace?.(workspacePhaseId),
            testId: "workflow-run-workspace-open",
          }
        : undefined;
    return {
      avatarIndex: pill.avatarIndex,
      laneClass: pill.laneClass,
      name: label,
      status: pill.status,
      title: label,
      ...(open === undefined ? {} : { open }),
    };
  };

  const renderPill = (pill: TimelinePill) => {
    const activity = pillActivity(graph, run, pill);
    const key = pillKey(pill);
    const questions = key === undefined ? [] : (questionsByInstance.get(key) ?? []);
    const counts: string[] = [];
    if (activity.asks > 0) {
      counts.push(
        format({ id: "chat.toolCall.workflow.graph.card.tasks" }, { count: activity.asks }),
      );
    }
    if (activity.reads > 0) {
      counts.push(
        format({ id: "chat.toolCall.workflow.graph.card.reads" }, { count: activity.reads }),
      );
    }
    // The pill can be opened <button>: In the block-class father element it only covers content, and the bandwidth will be short and long with the name.
    // The vertical flex The container allows each line to fill the column width (the same mechanism as the pill column on the card).
    return (
      <div className="flex min-w-0 flex-col" key={pill.key}>
        <WorkflowAgentPill {...pillProps(pill)}>
          {counts.length === 0 ? null : (
            <span className="shrink-0 font-mono text-ui-xs tabular-nums text-foreground-subtlest">
              {counts.join(" · ")}
            </span>
          )}
        </WorkflowAgentPill>
        {/* The question lies below the questioner and a step back ( 26px): It belongs to this line and does not belong to this station. */}
        {questions.map((question) => (
          <WorkflowRunQuestionRow
            className="ml-[26px]"
            key={question.qid}
            now={now}
            question={question}
          />
        ))}
      </div>
    );
  };

  return (
    <div
      className="wf-motion flex min-h-0 flex-1 flex-col overflow-auto pb-3 pt-2.5"
      data-testid="workflow-run-phases"
      ref={rootRef}
    >
      {model.stations.map((station, index) => {
        const expanded = open.has(station.id);
        const name = phaseDisplayName(station.naming, format);
        const status = station.status ?? "pending";
        const pending = status === "pending";
        const spine = sections[index] ?? { curves: [], rails: [] };
        // Branch stations complete right-to-right shift one-line: the nodes, pills and lights together, between the orbit 12px.
        const indent = station.track === 0 ? undefined : { paddingLeft: 39 + 12 * station.track };
        const roster = stationRoster(station.pills, { pins: ROSTER_PINS_PANE });
        return (
          <section
            className="relative"
            data-phase-id={station.id}
            data-phase-landed={landed?.phaseId === station.id ? "true" : undefined}
            data-phase-open={expanded ? "true" : "false"}
            data-phase-status={status}
            data-phase-track={station.track}
            data-testid="workflow-run-phase"
            key={station.id}
          >
            <SpinePieces section={spine} />
            <button
              aria-expanded={expanded}
              aria-label={intl.formatMessage(
                {
                  id: expanded
                    ? "chat.toolCall.workflow.run.phase.collapse"
                    : "chat.toolCall.workflow.run.phase.expand",
                },
                { name },
              )}
              className={cn(
                "wf-station-open relative flex h-9 w-full items-center gap-2 pl-[39px] pr-3 text-left outline-none transition-colors hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring/40",
                landed?.phaseId === station.id && "wf-landed",
              )}
              data-testid="workflow-run-phase-toggle"
              // Replacement time key The same name does not allow CSS Animation is back.
              key={landed?.phaseId === station.id ? landed.key : "head"}
              onClick={() => toggle(station.id)}
              style={indent}
              type="button"
            >
              <SpineLamp status={status} track={station.track} />
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-ui-base",
                  pending ? "text-foreground-subtle" : "font-medium text-foreground",
                )}
              >
                {name}
              </span>
              <span className="flex shrink-0 items-center gap-2.5 font-mono text-ui-xs tabular-nums text-foreground-subtlest">
                {expanded ? null : station.pills.length > ROSTER_THRESHOLD ? (
                  <RosterMeter counts={rosterCounts(station.pills)} mini />
                ) : (
                  <AvatarCluster nameOf={nameOf} pills={station.pills} />
                )}
                {station.fraction === undefined ? null : (
                  <span data-testid="workflow-run-phase-fraction">
                    {station.fraction.settled}/{station.fraction.observed}
                  </span>
                )}
                <Rounds station={station} />
                <ChevronRightIcon
                  aria-hidden
                  className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
                />
              </span>
            </button>
            {expanded ? (
              <div
                className="wf-unfold flex flex-col gap-1.5 pb-3 pl-[39px] pr-3 pt-0.5"
                style={indent}
              >
                {roster === undefined ? (
                  station.pills.map(renderPill)
                ) : (
                  <>
                    <div className="flex flex-col gap-1.5" data-testid="workflow-roster-pins">
                      {roster.pinned.map(renderPill)}
                    </div>
                    <WorkflowMoreRow
                      door={{
                        open: listed.has(station.id),
                        tally: rosterCounts(roster.rest),
                      }}
                      more={rosterMore(roster)}
                      onOpen={() => toggleListed(station.id)}
                    />
                    {listed.has(station.id) ? (
                      <WorkflowRoll
                        groups={rosterRoll(roster)}
                        renderRow={(pill, enterDelayMs) => (
                          <WorkflowAgentPill
                            enterDelayMs={enterDelayMs}
                            key={pill.key}
                            size="row"
                            {...pillProps(pill)}
                          >
                            {/* The sixth and subsequent subjects fall into the list: the first one of the ends ?, The problem itself is not here repeated. */}
                            {pill.asking === true ? (
                              <CircleHelpIcon
                                aria-hidden
                                className="size-3 shrink-0 text-warning"
                                data-testid="workflow-roll-asking"
                              />
                            ) : null}
                          </WorkflowAgentPill>
                        )}
                      />
                    ) : null}
                  </>
                )}
              </div>
            ) : null}
          </section>
        );
      })}
      {orphanQuestions.length === 0 ? null : (
        <div
          className="flex flex-col gap-1 pl-[39px] pr-3 pt-2"
          data-testid="workflow-run-orphan-questions"
        >
          <span className="text-ui-xs font-medium text-foreground-subtle">
            {intl.formatMessage({ id: "chat.toolCall.workflow.run.questions.title" })}
          </span>
          {orphanQuestions.map((question) => (
            <WorkflowRunQuestionRow key={question.qid} now={now} question={question} showAsker />
          ))}
        </div>
      )}
    </div>
  );
});
