// Agent Office side pane tab (specs/agent-office.md). A live projection only: the task's
// conversation projection (through a session lease, like Background tasks) plus the workspace's
// live rooms through IRoomService. It owns no task, room or agent state; zoom and the
// Office/List choice are session-only view state.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { OrbitIcon, ListIcon, MinusIcon, MessagesSquareIcon, PlusIcon } from "lucide-react";
import type { RoomPresetId, RoomSnapshot } from "@orvlet/shared/model-rooms";
import type { IRoomService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import type {
  AgentOfficeSidePaneTab,
  OpenScopedSubagentSideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
} from "@/lib/workspaceSidePane.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import { useRoomList } from "@/rooms/useRooms.js";
import { AgentUsageProbe, useBackgroundAgentUsage } from "@/app-shell/BackgroundAgentUsageProbe.js";
import { AgentOfficeScene } from "@/app-shell/AgentOfficeScene.js";
import {
  AGENT_OFFICE_ZONE_LABELS,
  agentOfficeMotionEnabled,
  buildAgentOfficeModel,
  isLiveRoomStatus,
  agentOfficePaneTooNarrow,
  selectAgentOfficeView,
  type AgentOfficeOccupant,
  type AgentOfficePendingApproval,
} from "@/app-shell/agentOfficeModel.js";

export interface AgentOfficeRoomsRequest {
  /** Open the Rooms view with the setup sheet in create mode. */
  create?: boolean;
  /** With `create`: the preset the setup sheet opens with (Debate room asks for "debate"). */
  preset?: RoomPresetId;
  /** Open the Rooms view with this room selected. */
  roomId?: string;
}

export interface AgentOfficeSidePaneProps {
  tab: AgentOfficeSidePaneTab;
  visible: boolean;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
  onOpenWorkflowRun?: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  onOpenRooms?: (request: AgentOfficeRoomsRequest) => void;
}

const EMPTY: readonly never[] = [];
const ZOOMS = [0.75, 1, 1.25, 1.5] as const;

/** Snapshots of the workspace's rooms with a live run; list status decides which to read. */
function useLiveRoomSnapshots(
  service: IRoomService | null,
  workspace: { workspacePath: string; workspaceIdentity?: string },
): { rooms: RoomSnapshot[]; loading: boolean } {
  const { rooms: listed, loading } = useRoomList(service, workspace, "");
  const [snapshots, setSnapshots] = useState<ReadonlyMap<string, RoomSnapshot>>(() => new Map());
  const liveIds = useMemo(
    () => listed.filter((item) => isLiveRoomStatus(item.status)).map((item) => item.roomId),
    [listed],
  );
  const liveKey = liveIds.join("\n");
  useEffect(() => {
    if (!service) return;
    const ids = new Set(liveKey ? liveKey.split("\n") : []);
    let disposed = false;
    setSnapshots((current) => {
      const kept = new Map([...current].filter(([id]) => ids.has(id)));
      return kept.size === current.size ? current : kept;
    });
    const changed = service.onDidChangeRoom((next) => {
      if (disposed || !ids.has(next.roomId)) return;
      setSnapshots((current) => {
        const before = current.get(next.roomId);
        if (before && before.updatedAt >= next.updatedAt) return current;
        return new Map(current).set(next.roomId, next);
      });
    });
    const deleted = service.onDidDeleteRoom((event) => {
      if (disposed) return;
      setSnapshots((current) => {
        if (!current.has(event.roomId)) return current;
        const next = new Map(current);
        next.delete(event.roomId);
        return next;
      });
    });
    for (const roomId of ids) {
      void service
        .getRoom({ roomId })
        .then((room) => {
          if (disposed || !room) return;
          setSnapshots((current) => {
            const before = current.get(roomId);
            return before && before.updatedAt >= room.updatedAt ? current : new Map(current).set(roomId, room);
          });
        })
        .catch((error: unknown) => logger.warn("[agent-office] could not read a room", error));
    }
    return () => {
      disposed = true;
      changed.dispose();
      deleted.dispose();
    };
  }, [liveKey, service]);
  return { rooms: useMemo(() => [...snapshots.values()], [snapshots]), loading };
}

/** OS reduce-motion + Orvlet's own setting, kept current while the pane lives. */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const read = () =>
      setReduced(Boolean(media?.matches) || document.documentElement.dataset.reduceMotion === "reduce");
    read();
    media?.addEventListener?.("change", read);
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduce-motion"] });
    return () => {
      media?.removeEventListener?.("change", read);
      observer.disconnect();
    };
  }, []);
  return reduced;
}

/** True while the app shows its dark theme (the office then uses its night palette). */
function useDarkAppTheme(): boolean {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    const read = () =>
      setDark(
        root.classList.contains("theme-orvlet-dark") ||
          root.classList.contains("theme-orvlet-dim") ||
          root.classList.contains("dark"),
      );
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

const formatTokens = (tokens: number) =>
  tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : tokens >= 1_000 ? `${(tokens / 1_000).toFixed(1)}k` : `${tokens}`;

export const AgentOfficeSidePane = memo(function AgentOfficeSidePane(props: AgentOfficeSidePaneProps) {
  const { tab } = props;
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );
  return (
    <V4PaneConversationProvider scope={scope}>
      <AgentOfficeContents {...props} />
    </V4PaneConversationProvider>
  );
});

const AgentOfficeContents = memo(function AgentOfficeContents({
  tab,
  visible,
  onOpenSubagentSession,
  onOpenWorkflowRun,
  onOpenRooms,
}: AgentOfficeSidePaneProps) {
  const { layer } = useV4Conversation();
  const [lease, setLease] = useState<SessionLease | null>(null);
  useEffect(() => {
    const nextLease = layer.acquire(tab.rootSessionId);
    setLease(nextLease);
    return () => nextLease.release();
  }, [layer, tab.rootSessionId]);
  const snapshot = useConversationProjection(lease).snapshot;
  const backgroundWorks = snapshot?.backgroundWorks ?? EMPTY;
  const { agentUsage, agentSessionIds, handleAgentUsage } = useBackgroundAgentUsage(backgroundWorks, snapshot?.subagents);

  const services = useOptionalBaseWorkspaceServices();
  const roomService = services?.roomService ?? null;
  const roomWorkspace = useMemo(
    () => ({ workspacePath: tab.workspacePath, ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}) }),
    [tab.workspaceIdentity, tab.workspacePath],
  );
  const { rooms, loading: roomsLoading } = useLiveRoomSnapshots(tab.remoteSessionId ? null : roomService, roomWorkspace);

  // Approvals the task's subagents wait on (the runtime tags them with their child session).
  const pendingApprovals = useMemo<AgentOfficePendingApproval[]>(
    () =>
      (snapshot?.pendingInteractions ?? []).flatMap((interaction) => {
        const payload = interaction.payload;
        if (!("origin" in payload) || payload.origin?.kind !== "subagent") return [];
        const toolName = payload.kind === "permission" ? payload.toolName : payload.kind === "userInput" ? payload.toolName : undefined;
        return [{ childSessionId: payload.origin.childSessionId, ...(toolName ? { toolName } : {}) }];
      }),
    [snapshot?.pendingInteractions],
  );
  const model = useMemo(
    () =>
      buildAgentOfficeModel({
        backgroundWorks,
        runningSubagents: snapshot?.subagents?.running ?? EMPTY,
        workflowRuns: snapshot?.workflowRuns?.runs ?? EMPTY,
        agentUsage,
        ...(snapshot?.config?.model ? { sessionModel: snapshot.config.model } : {}),
        rooms,
        pendingApprovals,
      }),
    [agentUsage, backgroundWorks, pendingApprovals, rooms, snapshot?.config?.model, snapshot?.subagents, snapshot?.workflowRuns],
  );
  const night = useDarkAppTheme();

  const reducedMotion = usePrefersReducedMotion();
  const motion = agentOfficeMotionEnabled({ visible, prefersReducedMotion: reducedMotion, appReduceMotion: false });
  const [zoomIndex, setZoomIndex] = useState(1);
  // Only the List choice is stored; "Office" clears it, so a narrow pane still gets the roster.
  const [listForced, setListForced] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const [widthPx, setWidthPx] = useState<number | undefined>(undefined);
  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    // The side pane animates/locks its content width while opening, so re-read the laid-out
    // width whenever the pane becomes visible as well as on every resize.
    const read = () => {
      const width = element.getBoundingClientRect().width;
      if (width) setWidthPx(width);
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);
  const view = selectAgentOfficeView({ ...(listForced ? { forced: "list" as const } : {}), ...(widthPx !== undefined ? { widthPx } : {}) });
  const tooNarrow = agentOfficePaneTooNarrow(widthPx);
  const loading = snapshot === null && roomsLoading;
  const empty = !loading && model.occupants.length === 0;

  const selectOccupant = useCallback(
    (occupant: AgentOfficeOccupant) => {
      const target = occupant.target;
      if (!target) return;
      if (target.kind === "subagent-session") {
        onOpenSubagentSession({
          workspacePath: tab.workspacePath,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
          ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
          rootSessionId: tab.rootSessionId,
          parentSessionId: tab.rootSessionId,
          childSessionId: target.childSessionId,
          subagentType: target.subagentType,
          title: target.title,
        });
      } else if (target.kind === "workflow-run") {
        if (!target.toolCallId || !onOpenWorkflowRun) return;
        onOpenWorkflowRun({
          workspacePath: tab.workspacePath,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
          ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
          parentSessionId: tab.rootSessionId,
          toolCallId: target.toolCallId,
          runId: target.runId,
          ...(target.workflowName ? { workflowName: target.workflowName } : {}),
        });
      } else {
        onOpenRooms?.({ roomId: target.roomId });
      }
    },
    [onOpenRooms, onOpenSubagentSession, onOpenWorkflowRun, tab],
  );
  const occupantClickable = useCallback(
    (occupant: AgentOfficeOccupant): boolean =>
      occupant.target?.kind === "subagent-session" ||
      (occupant.target?.kind === "workflow-run" && Boolean(occupant.target.toolCallId && onOpenWorkflowRun)) ||
      (occupant.target?.kind === "room" && Boolean(onOpenRooms)),
    [onOpenRooms, onOpenWorkflowRun],
  );

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col bg-background" data-testid="agent-office-pane">
      {agentSessionIds.map((childSessionId) => (
        <AgentUsageProbe key={childSessionId} childSessionId={childSessionId} onUsage={handleAgentUsage} />
      ))}
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1">
        <h2 className="mr-1 flex items-center gap-1.5 text-ui-base font-medium text-foreground">
          <OrbitIcon className="size-4 text-foreground-subtle" aria-hidden="true" />
          Agent Office
        </h2>
        <span className="text-ui-xs text-foreground-subtle" role="status">
          {loading
            ? "Loading agents…"
            : `${model.counts.working} working · ${model.counts.waiting + model.counts.blocked} need you · ${model.counts.done} done`}
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Zoom out" title="Zoom out" disabled={zoomIndex <= 0 || view !== "scene"} onClick={() => setZoomIndex((i) => Math.max(0, i - 1))}>
            <MinusIcon className="size-3.5" aria-hidden="true" />
          </Button>
          <span className="min-w-9 text-center text-ui-xs text-foreground-subtle" aria-live="off">{Math.round(ZOOMS[zoomIndex]! * 100)}%</span>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Zoom in" title="Zoom in" disabled={zoomIndex >= ZOOMS.length - 1 || view !== "scene"} onClick={() => setZoomIndex((i) => Math.min(ZOOMS.length - 1, i + 1))}>
            <PlusIcon className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-ui-xs"
            aria-pressed={view === "list"}
            disabled={view === "list" && tooNarrow && !listForced}
            title={view === "list" && tooNarrow && !listForced ? "The pane is too narrow for the office scene; widen it to see the office" : undefined}
            onClick={() => setListForced(view !== "list")}
          >
            {view === "list" ? <OrbitIcon className="size-3.5" aria-hidden="true" /> : <ListIcon className="size-3.5" aria-hidden="true" />}
            {view === "list" ? "Office" : "List"}
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        {view === "scene" && !empty ? (
          <AgentOfficeScene seated={model.seated} motion={motion} zoom={ZOOMS[zoomIndex]!} night={night} onSelect={selectOccupant} />
        ) : null}
        {empty ? (
          <div className="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border p-3" data-testid="agent-office-empty">
            <p className="text-ui-base font-medium text-foreground">No agents are working in this task yet.</p>
            <p className="text-ui-sm text-foreground-subtle">
              Agents this chat starts — subagents and workflow agents — take a desk here automatically. To watch models
              talk to and debate each other instead, start a room.
            </p>
            {onOpenRooms ? (
              <Button type="button" size="sm" onClick={() => onOpenRooms({ create: true })} data-testid="agent-office-new-room">
                <MessagesSquareIcon className="size-4" aria-hidden="true" />
                New room…
              </Button>
            ) : null}
          </div>
        ) : null}
        {!empty ? (
          <section aria-label="Agent crew" className={cn("agent-office-party rounded-md p-1", view === "scene" && "mt-2")}>
            <h3 className="agent-office-party-title mb-1 px-1.5 pt-0.5 text-ui-sm font-medium">
              Crew{model.overflowCount > 0 ? ` · ${model.overflowCount} more than the deck seats` : ""}
            </h3>
            <ul className="flex flex-col" data-testid="agent-office-roster">
              {model.occupants.map((occupant) => {
                const clickable = occupantClickable(occupant);
                return (
                  <li key={occupant.key}>
                    <button
                      type="button"
                      disabled={!clickable}
                      title={clickable ? `Open ${occupant.name}` : "This agent has no openable session"}
                      className="agent-office-party-row flex min-h-11 w-full min-w-0 items-center gap-2 rounded px-1.5 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
                      onClick={() => selectOccupant(occupant)}
                      data-roster-key={occupant.key}
                      data-zone={occupant.zone}
                    >
                      <span aria-hidden="true" className="agent-office-party-swatch size-3 shrink-0 rounded-sm" style={{ backgroundColor: occupant.color }} />
                      <span className="min-w-0 flex-1">
                        <span className="agent-office-party-name block truncate text-ui-sm font-medium">{occupant.name}</span>
                        <span className="agent-office-party-sub block truncate text-ui-xs">
                          {occupant.role}
                          {occupant.model ? ` · ${occupant.model}` : ""}
                          {occupant.locality ? ` · ${occupant.locality === "local" ? "Local" : "Cloud"}` : ""}
                          {occupant.tokens !== undefined ? ` · ${formatTokens(occupant.tokens)} tokens` : ""}
                        </span>
                        {occupant.budget ? (
                          <span className="mt-0.5 flex items-center gap-1.5">
                            <span className="agent-office-party-sub text-ui-xs">{occupant.budget.label}</span>
                            <span
                              className="agent-office-party-meter h-1.5 w-20 overflow-hidden rounded-sm"
                              role="meter"
                              aria-label={`${occupant.budget.label} used`}
                              aria-valuemin={0}
                              aria-valuemax={occupant.budget.limit}
                              aria-valuenow={occupant.budget.used}
                            >
                              <span className="block h-full" style={{ width: `${Math.round((occupant.budget.used / occupant.budget.limit) * 100)}%` }} />
                            </span>
                            <span className="agent-office-party-sub text-ui-xs">
                              {occupant.budget.used}/{occupant.budget.limit}
                            </span>
                          </span>
                        ) : null}
                      </span>
                      <span className="shrink-0 text-right">
                        <span className="agent-office-party-zone block text-ui-xs font-medium" data-zone={occupant.zone}>
                          {AGENT_OFFICE_ZONE_LABELS[occupant.zone]}
                        </span>
                        <span className="agent-office-party-sub block max-w-36 truncate text-ui-xs">{occupant.statusText}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
        {!roomService || tab.remoteSessionId ? (
          <p className="mt-2 px-1 text-ui-xs text-foreground-subtlest" role="status">
            Rooms need a local project, so this office shows this task&apos;s agents only.
          </p>
        ) : null}
      </div>
    </div>
  );
});
