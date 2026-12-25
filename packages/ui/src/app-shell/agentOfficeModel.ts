// Agent Office projection (specs/agent-office.md). Pure: joins the two authoritative renderer
// feeds — the open task's conversation projection (running/finished subagents, background works,
// workflow runs) and the workspace's live room snapshots (IRoomService) — into office occupants.
// It invents no agents, activity or dialogue; unknown locality stays unlabelled.
import { formatModelDisplayName } from "@orvlet/shared";
import type { RoomSnapshot } from "@orvlet/shared/model-rooms";
import type {
  BackgroundWorkSummary,
  RunningSubagentSummary,
  WorkflowRunState,
} from "@orvlet/shared/orvlet-protocol-v4";
import { modelLabel, participantStatusLabel, roomColor } from "@/rooms/roomsModel.js";
import { workflowDetail, type BackgroundAgentUsage } from "@/app-shell/backgroundTasksWorkflowDetail.js";

export type AgentOfficeZone = "working" | "waiting" | "blocked" | "idle" | "done";
/**
 * Where on the office map an occupant stands. Derived only from real data (zone, tool name,
 * subagent type, room membership); an activity the data does not name uses the general desk.
 */
export type AgentOfficeStation =
  | "desk"
  | "terminal"
  | "kiosk"
  | "library"
  | "workshop"
  | "roundtable"
  | "bench"
  | "lounge"
  | "board";
/** The little emote over a sprite: "..." working, "!" needs you, "?" blocked, "Zzz" idle. */
export type AgentOfficeEmote = "..." | "!" | "?" | "Zzz" | null;
export type AgentOfficeSource = "subagent" | "workflow" | "room";
/** Proven locality only; absent means the owner did not say (never guessed). */
export type AgentOfficeLocality = "local" | "cloud";

export type AgentOfficeTarget =
  | { kind: "subagent-session"; childSessionId: string; subagentType: string; title: string }
  | { kind: "workflow-run"; runId: string; toolCallId?: string; workflowName?: string }
  | { kind: "room"; roomId: string };

export interface AgentOfficeOccupant {
  key: string;
  source: AgentOfficeSource;
  name: string;
  /** Subagent type, workflow/phase, or room title (+ role). */
  role: string;
  model?: string;
  locality?: AgentOfficeLocality;
  zone: AgentOfficeZone;
  /** Short real status for the bubble and roster (never invented dialogue). */
  statusText: string;
  /** Shirt colour as CSS colour; never encodes status. */
  color: string;
  /** Map station for the scene, from real data only (see AgentOfficeStation). */
  station: AgentOfficeStation;
  emote: AgentOfficeEmote;
  /** Tokens the agent used, when its owner reports them (no limit is known, so no bar). */
  tokens?: number;
  /** A real limit with real usage (a room's turn budget); drawn as a bar only when present. */
  budget?: { label: string; used: number; limit: number };
  startedAt?: number;
  target?: AgentOfficeTarget;
}

/** Pending approvals raised by a task's subagents (from the conversation's pendingInteractions). */
export interface AgentOfficePendingApproval {
  childSessionId: string;
  toolName?: string;
}

const TERMINAL_TOOLS = /^(bash|shell|terminal|run|exec|command|powershell)/iu;
const KIOSK_TOOLS = /(webfetch|websearch|browser|fetch|navigate|url|http)/iu;
const LIBRARY_TOOLS = /^(read|grep|glob|search|find|ls|list|explore|research|lookup|notebookread)/iu;
const WORKSHOP_TOOLS = /^(write|edit|multiedit|notebookedit|patch|apply|create|mcp__)/iu;

/**
 * Station from the real activity: the zone first, then the named tool, then the subagent type.
 * Unknown work goes to the general desk; nothing is guessed from free text.
 */
export function agentOfficeStation(input: {
  zone: AgentOfficeZone;
  source: AgentOfficeSource;
  toolName?: string;
  subagentType?: string;
}): AgentOfficeStation {
  if (input.zone === "waiting") return "bench";
  if (input.zone === "idle") return input.source === "room" ? "roundtable" : "lounge";
  if (input.zone === "done") return "board";
  if (input.source === "room") return "roundtable";
  const tool = input.toolName?.trim() ?? "";
  if (tool) {
    if (TERMINAL_TOOLS.test(tool)) return "terminal";
    if (KIOSK_TOOLS.test(tool)) return "kiosk";
    if (LIBRARY_TOOLS.test(tool)) return "library";
    if (WORKSHOP_TOOLS.test(tool)) return "workshop";
  }
  const type = input.subagentType?.trim().toLowerCase() ?? "";
  if (type === "explore" || type.includes("research")) return "library";
  return "desk";
}

export function agentOfficeEmote(zone: AgentOfficeZone): AgentOfficeEmote {
  switch (zone) {
    case "working":
      return "...";
    case "waiting":
      return "!";
    case "blocked":
      return "?";
    case "idle":
      return "Zzz";
    case "done":
      return null;
  }
}

export interface AgentOfficeModel {
  /** Everyone, in roster order (busy zones first, newest first within a zone). */
  occupants: AgentOfficeOccupant[];
  /** The occupants drawn in the scene (the first `MAX_SEATED`). */
  seated: AgentOfficeOccupant[];
  /** How many real occupants are listed in the roster but not seated. */
  overflowCount: number;
  counts: Record<AgentOfficeZone, number>;
}

/** Scene bound (specs/agent-office.md): the roster always lists everyone past it. */
export const AGENT_OFFICE_MAX_SEATED = 24;

const ZONE_ORDER: Record<AgentOfficeZone, number> = { working: 0, waiting: 1, blocked: 2, idle: 3, done: 4 };

/** Deterministic shirt colour for occupants whose owner did not assign one. */
function colorForKey(key: string): string {
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) hash = (hash * 31 + key.charCodeAt(index)) | 0;
  return roomColor(Math.abs(hash));
}

function modelText(model: string | undefined): string | undefined {
  const trimmed = model?.trim();
  return trimmed ? formatModelDisplayName(trimmed) : undefined;
}

export interface BuildAgentOfficeInput {
  backgroundWorks: readonly BackgroundWorkSummary[];
  runningSubagents: readonly RunningSubagentSummary[];
  workflowRuns: readonly WorkflowRunState[];
  /** Child-session model/tokens by child session id (read through leases by the pane). */
  agentUsage?: Readonly<Record<string, BackgroundAgentUsage>>;
  /** The open task's own model: what workflow agents run on when the run names none. */
  sessionModel?: string;
  /** Snapshots of the workspace's rooms; only live runs seat occupants. */
  rooms: readonly RoomSnapshot[];
  /** Approvals the task's subagents are waiting on; they win over any other subagent state. */
  pendingApprovals?: readonly AgentOfficePendingApproval[];
}

const LIVE_ROOM_STATUSES = new Set(["running", "waiting-for-user", "waiting-for-approval", "paused"]);

/** A room seats occupants only while a run is live (its list-row status is enough to tell). */
export function isLiveRoomStatus(status: string): boolean {
  return LIVE_ROOM_STATUSES.has(status);
}

function subagentOccupants(input: BuildAgentOfficeInput): AgentOfficeOccupant[] {
  const occupants: AgentOfficeOccupant[] = [];
  const workByChild = new Map<string, BackgroundWorkSummary>();
  for (const work of input.backgroundWorks) {
    if (work.kind === "subagent" && work.childSessionId) workByChild.set(work.childSessionId, work);
  }
  const approvalByChild = new Map((input.pendingApprovals ?? []).map((approval) => [approval.childSessionId, approval] as const));
  const approvalText = (approval: AgentOfficePendingApproval) =>
    approval.toolName ? `Waiting to use ${approval.toolName}` : "Waiting for your approval";
  const usage = (childSessionId: string | undefined) => {
    const used = childSessionId ? input.agentUsage?.[childSessionId] : undefined;
    return {
      ...(modelText(used?.model) ? { model: modelText(used?.model) } : {}),
      ...(used && used.tokens > 0 ? { tokens: used.tokens } : {}),
    };
  };
  const runningChildren = new Set<string>();
  for (const agent of input.runningSubagents) {
    runningChildren.add(agent.childSessionId);
    const approval = approvalByChild.get(agent.childSessionId);
    const blocked = !approval && (agent.status === "blocked" || workByChild.get(agent.childSessionId)?.blocked === true);
    const zone: AgentOfficeZone = approval || agent.status === "waiting" ? "waiting" : blocked ? "blocked" : "working";
    const key = `subagent:${agent.childSessionId}`;
    occupants.push({
      key,
      source: "subagent",
      name: agent.title,
      role: agent.subagentType || "Subagent",
      ...usage(agent.childSessionId),
      zone,
      statusText: approval
        ? approvalText(approval)
        : blocked
          ? "Blocked"
          : agent.summary?.trim() || (zone === "waiting" ? "Waiting" : "Working"),
      color: colorForKey(key),
      station: agentOfficeStation({
        zone,
        source: "subagent",
        ...(approval?.toolName ? { toolName: approval.toolName } : {}),
        subagentType: agent.subagentType,
      }),
      emote: agentOfficeEmote(zone),
      ...(agent.startedAt !== undefined ? { startedAt: agent.startedAt } : {}),
      target: {
        kind: "subagent-session",
        childSessionId: agent.childSessionId,
        subagentType: agent.subagentType,
        title: agent.title,
      },
    });
  }
  for (const work of input.backgroundWorks) {
    if (work.kind !== "subagent") continue;
    if (work.childSessionId && runningChildren.has(work.childSessionId)) continue;
    const key = work.childSessionId ? `subagent:${work.childSessionId}` : `subagent-work:${work.workId}`;
    // A pending approval of this child wins: its work cannot be done while it asks the user.
    const approval = work.childSessionId ? approvalByChild.get(work.childSessionId) : undefined;
    const zone: AgentOfficeZone = approval
      ? "waiting"
      : work.status === "running"
        ? work.blocked
          ? "blocked"
          : "working"
        : work.status === "failed"
          ? "blocked"
          : "done";
    occupants.push({
      key,
      source: "subagent",
      name: work.title,
      role: "Subagent",
      ...usage(work.childSessionId),
      zone,
      statusText: approval
        ? approvalText(approval)
        : work.status === "running"
          ? work.blocked
            ? "Blocked"
            : "Working"
          : work.status === "failed"
            ? "Failed"
            : work.status === "cancelled"
              ? "Stopped"
              : "Done",
      color: colorForKey(key),
      station: agentOfficeStation({ zone, source: "subagent", ...(approval?.toolName ? { toolName: approval.toolName } : {}) }),
      emote: agentOfficeEmote(zone),
      startedAt: work.startedAt,
      ...(work.childSessionId
        ? {
            target: {
              kind: "subagent-session" as const,
              childSessionId: work.childSessionId,
              subagentType: "",
              title: work.title,
            },
          }
        : {}),
    });
  }
  return occupants;
}

function workflowOccupants(input: BuildAgentOfficeInput): AgentOfficeOccupant[] {
  const occupants: AgentOfficeOccupant[] = [];
  // The run's display title lives on its background work summary (same join as Background tasks).
  const titleByRunId = new Map(
    input.backgroundWorks.flatMap((work) =>
      work.kind === "workflow" && work.title && work.title !== work.workId ? [[work.workId, work.title] as const] : [],
    ),
  );
  for (const run of input.workflowRuns) {
    const detail = workflowDetail(run, input.sessionModel);
    const runTitle = titleByRunId.get(run.runId);
    const runName = runTitle ?? "Workflow";
    for (const agent of detail.agents ?? []) {
      const key = `workflow:${run.runId}:${agent.key}`;
      const zone: AgentOfficeZone =
        agent.status === "running"
          ? "working"
          : agent.status === "failed"
            ? "blocked"
            : agent.status === "waiting"
              ? "idle"
              : "done";
      occupants.push({
        key,
        source: "workflow",
        name: agent.name,
        role: agent.phaseName ? `${runName} · ${agent.phaseName}` : runName,
        ...(modelText(agent.model) ? { model: modelText(agent.model) } : {}),
        zone,
        statusText:
          agent.status === "running"
            ? agent.lastTool || "Working"
            : agent.status === "failed"
              ? "Failed"
              : agent.status === "waiting"
                ? "Waiting for its phase"
                : agent.status === "stopped"
                  ? "Stopped"
                  : "Done",
        color: colorForKey(key),
        station: agentOfficeStation({ zone, source: "workflow", ...(agent.lastTool ? { toolName: agent.lastTool } : {}) }),
        emote: agentOfficeEmote(zone),
        ...(agent.startedAt !== undefined ? { startedAt: agent.startedAt } : {}),
        target: {
          kind: "workflow-run",
          runId: run.runId,
          ...(run.toolCallId ? { toolCallId: run.toolCallId } : {}),
          ...(runTitle ? { workflowName: runTitle } : {}),
        },
      });
    }
  }
  return occupants;
}

function roomOccupants(rooms: readonly RoomSnapshot[]): AgentOfficeOccupant[] {
  const occupants: AgentOfficeOccupant[] = [];
  for (const room of rooms) {
    if (!LIVE_ROOM_STATUSES.has(room.run.status)) continue;
    const localIds = room.run.localParticipantIds ? new Set(room.run.localParticipantIds) : null;
    const typingIds = new Set((room.run.typing ?? []).map((entry) => entry.participantId));
    const mutedIds = new Set(room.run.muted ?? []);
    const approvalByParticipant = new Map(
      (room.run.pendingApprovals ?? []).map((approval) => [approval.participantId, approval] as const),
    );
    const roomWaiting = room.run.status === "waiting-for-user" || room.run.status === "waiting-for-approval";
    for (const participant of room.config.participants) {
      const stats = room.stats.find((entry) => entry.participantId === participant.id);
      const approval = approvalByParticipant.get(participant.id);
      const working =
        !approval &&
        (typingIds.has(participant.id) || stats?.status === "thinking" || stats?.status === "speaking");
      const zone: AgentOfficeZone =
        stats?.status === "error"
          ? "blocked"
          : approval || stats?.status === "queued"
            ? "waiting"
            : working
              ? "working"
              : stats?.status === "done"
                ? "done"
                : roomWaiting
                  ? "waiting"
                  : "idle";
      occupants.push({
        key: `room:${room.roomId}:${participant.id}`,
        source: "room",
        name: participant.name,
        role: participant.role === "speaker" ? room.config.title : `${room.config.title} · ${participant.role}`,
        model: modelLabel(participant.selection),
        ...(localIds ? { locality: localIds.has(participant.id) ? ("local" as const) : ("cloud" as const) } : {}),
        zone,
        statusText: approval
          ? `Waiting to use ${approval.toolName}`
          : mutedIds.has(participant.id)
            ? "Muted"
            : zone === "done"
              ? "Done"
              : participantStatusLabel(stats),
        color: roomColor(participant.colorIndex),
        station: agentOfficeStation({ zone, source: "room", ...(approval?.toolName ? { toolName: approval.toolName } : {}) }),
        emote: agentOfficeEmote(zone),
        ...(stats && stats.inputTokens + stats.outputTokens > 0 ? { tokens: stats.inputTokens + stats.outputTokens } : {}),
        ...(room.run.turnBudget > 0
          ? { budget: { label: "Turns", used: Math.min(room.run.turnCount, room.run.turnBudget), limit: room.run.turnBudget } }
          : {}),
        startedAt: room.updatedAt,
        target: { kind: "room", roomId: room.roomId },
      });
    }
  }
  return occupants;
}

export function buildAgentOfficeModel(input: BuildAgentOfficeInput): AgentOfficeModel {
  const all = [...subagentOccupants(input), ...workflowOccupants(input), ...roomOccupants(input.rooms)];
  const occupants = all.toSorted(
    (left, right) =>
      ZONE_ORDER[left.zone] - ZONE_ORDER[right.zone] ||
      (right.startedAt ?? 0) - (left.startedAt ?? 0) ||
      left.key.localeCompare(right.key),
  );
  const counts: Record<AgentOfficeZone, number> = { working: 0, waiting: 0, blocked: 0, idle: 0, done: 0 };
  for (const occupant of occupants) counts[occupant.zone] += 1;
  return {
    occupants,
    seated: occupants.slice(0, AGENT_OFFICE_MAX_SEATED),
    overflowCount: Math.max(0, occupants.length - AGENT_OFFICE_MAX_SEATED),
    counts,
  };
}

export type AgentOfficeView = "scene" | "list";

/** Narrow panes and an explicit user choice fall back to the roster list (same live state). */
export function selectAgentOfficeView(input: {
  /** The user's List choice; absent means automatic ("Office" clears it, never forces the scene). */
  forced?: "list";
  /** Pane content width in CSS pixels; unknown width keeps the scene. */
  widthPx?: number;
}): AgentOfficeView {
  if (input.forced === "list") return "list";
  return agentOfficePaneTooNarrow(input.widthPx) ? "list" : "scene";
}

/** Below ~340 px the scene is replaced by the roster whatever the toggle says. */
export function agentOfficePaneTooNarrow(widthPx: number | undefined): boolean {
  return widthPx !== undefined && widthPx < 340;
}

/** Motion runs only when visible and allowed by the OS and Orvlet's own reduce-motion setting. */
export function agentOfficeMotionEnabled(input: {
  visible: boolean;
  prefersReducedMotion: boolean;
  appReduceMotion: boolean;
}): boolean {
  return input.visible && !input.prefersReducedMotion && !input.appReduceMotion;
}

export const AGENT_OFFICE_ZONE_LABELS: Record<AgentOfficeZone, string> = {
  working: "Working",
  waiting: "Waiting for you",
  blocked: "Blocked",
  idle: "Idle",
  done: "Done",
};
