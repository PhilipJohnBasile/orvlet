// Live push and streaming hub for Local Host bot rooms (specs/bot-rooms.md, "Live push and
// streaming transcript updates"). Owns snapshot push notifications (deduped by serialized
// fingerprint with monotonic revisions), lazy non-persistent board directory watches for
// out-of-band TeamChannel appends, and per-bot turn stream relays from `onDynamicTaskEvent`.
import { watch, type FSWatcher } from "node:fs";
import { Emitter, type Event, type IDisposable } from "@orvlet/rpc";
import type { OrvletStreamEvent } from "@orvlet/shared";
import type { IOrvletTaskService } from "../session/orvletTaskService.js";
import type { TeamRoomsChangeEvent, TeamRoomsSnapshot, TeamRoomStreamEvent } from "./teamRooms.js";

const STEP_MAX = 80;
const BOARD_WATCH_DEBOUNCE_MS = 80;
const TEAM_CHANNEL_TOOL = "teamchannel";

export type TeamRoomStreamTaskPort = Partial<Pick<IOrvletTaskService, "onDynamicTaskEvent">>;

export interface WatchedRoomTurn {
  dir: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  roomId: string;
  profileId: string;
  taskId: string;
  thread?: string;
}

interface ActiveTurnStream {
  turn: WatchedRoomTurn;
  seq: number;
  lastStep?: string;
  subscription?: IDisposable;
}

function clipStep(text: string): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  return clean.length > STEP_MAX ? `${clean.slice(0, STEP_MAX - 1)}…` : clean;
}

function isTeamChannelTool(toolName?: string, kind?: string): boolean {
  return toolName?.toLowerCase() === TEAM_CHANNEL_TOOL || kind?.toLowerCase() === TEAM_CHANNEL_TOOL;
}

/** Concise active-step label for a bot's live row from a top-level task stream event. */
export function formatTeamRoomLiveStep(event: OrvletStreamEvent): string | undefined {
  switch (event.type) {
    case "task_run_started":
      return "Starting";
    case "agent_thought_chunk":
      return "Thinking";
    case "tool_call": {
      if (isTeamChannelTool(event.toolName, event.kind)) return "Posting to room";
      const label = event.title?.trim() || event.toolName?.trim() || event.kind?.trim();
      return label ? clipStep(label) : "Running tool";
    }
    case "tool_call_update": {
      if (event.status !== "in_progress" && event.status !== "pending") return undefined;
      if (isTeamChannelTool(event.toolName, event.kind)) return "Posting to room";
      const label = event.title?.trim() || event.toolName?.trim() || event.kind?.trim();
      return label ? clipStep(label) : undefined;
    }
    case "permission_request":
      return "Waiting for approval";
    case "permission_response":
      return "Continuing";
    default:
      return undefined;
  }
}

export interface TeamRoomsLiveHub {
  readonly onDidChangeTeamRooms: Event<TeamRoomsChangeEvent>;
  readonly onDidStreamTeamRoom: Event<TeamRoomStreamEvent>;
  /** Remember a board directory so out-of-band appends push updates while listeners exist. */
  trackBoard(dir: string, workspaceKey: string): void;
  /** Push a fresh snapshot for a workspace if it changed since the last push. */
  publishSnapshot(dir: string, workspaceKey: string, snapshot: TeamRoomsSnapshot): void;
  /** Re-read and push a board's snapshot through the service's view builder. */
  refreshBoard(dir: string, workspaceKey: string): Promise<void>;
  /** Subscribe to a delivered bot turn's continuous stream for live text & step updates. */
  watchTurnStream(turn: WatchedRoomTurn): void;
  /** Dispose the bot turn's stream subscription and clear its live streaming buffer. */
  clearTurnStream(taskId: string): void;
}

export function createTeamRoomsLiveHub(deps: {
  tasks: TeamRoomStreamTaskPort;
  loadSnapshot: (dir: string) => Promise<TeamRoomsSnapshot>;
  warn: (message: string, detail?: Record<string, unknown>) => void;
}): TeamRoomsLiveHub {
  let revision = 0;
  let hasChangeListeners = false;
  const trackedBoards = new Map<string, string>();
  const watchers = new Map<string, FSWatcher>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const lastFingerprint = new Map<string, string>();
  const activeTurns = new Map<string, ActiveTurnStream>();
  const taskSeq = new Map<string, number>();

  const stopWatcher = (dir: string) => {
    const timer = debounceTimers.get(dir);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(dir);
    }
    const watcher = watchers.get(dir);
    if (watcher) {
      watchers.delete(dir);
      try {
        watcher.close();
      } catch {
        // Ignore close races on already-removed temporary board dirs.
      }
    }
  };

  const stopAllWatchers = () => {
    for (const dir of [...watchers.keys()]) stopWatcher(dir);
  };

  const scheduleBoardRefresh = (dir: string, workspaceKey: string) => {
    if (!hasChangeListeners || debounceTimers.has(dir)) return;
    const timer = setTimeout(() => {
      debounceTimers.delete(dir);
      if (!hasChangeListeners) return;
      void refreshBoard(dir, workspaceKey);
    }, BOARD_WATCH_DEBOUNCE_MS);
    timer.unref?.();
    debounceTimers.set(dir, timer);
  };

  const ensureWatcher = (dir: string, workspaceKey: string) => {
    if (!hasChangeListeners || watchers.has(dir)) return;
    try {
      const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
        if (filename && filename !== "board.jsonl") return;
        scheduleBoardRefresh(dir, workspaceKey);
      });
      watcher.on("error", () => stopWatcher(dir));
      watchers.set(dir, watcher);
    } catch {
      // Board directory may not exist yet (no room created); mutations will call trackBoard again once created.
    }
  };

  const changed = new Emitter<TeamRoomsChangeEvent>({
    onWillAddFirstListener: () => {
      hasChangeListeners = true;
      for (const [dir, key] of trackedBoards) ensureWatcher(dir, key);
    },
    onDidRemoveLastListener: () => {
      hasChangeListeners = false;
      stopAllWatchers();
    },
  });
  const streamed = new Emitter<TeamRoomStreamEvent>();

  function publishSnapshot(dir: string, workspaceKey: string, snapshot: TeamRoomsSnapshot): void {
    trackedBoards.set(dir, workspaceKey);
    if (hasChangeListeners) ensureWatcher(dir, workspaceKey);
    const fingerprint = JSON.stringify(snapshot);
    if (lastFingerprint.get(dir) === fingerprint) return;
    lastFingerprint.set(dir, fingerprint);
    revision += 1;
    changed.fire({ workspaceKey, revision, snapshot });
  }

  async function refreshBoard(dir: string, workspaceKey: string): Promise<void> {
    try {
      const snapshot = await deps.loadSnapshot(dir);
      publishSnapshot(dir, workspaceKey, snapshot);
    } catch (cause) {
      deps.warn("live room snapshot refresh failed", { error: cause instanceof Error ? cause.message : String(cause) });
    }
  }

  function emitStream(active: ActiveTurnStream, payload: Pick<TeamRoomStreamEvent, "kind" | "text" | "step">): void {
    const seq = (taskSeq.get(active.turn.taskId) ?? active.seq) + 1;
    taskSeq.set(active.turn.taskId, seq);
    active.seq = seq;
    streamed.fire({
      workspaceKey: active.turn.workspaceKey,
      roomId: active.turn.roomId,
      profileId: active.turn.profileId,
      taskId: active.turn.taskId,
      ...(active.turn.thread ? { thread: active.turn.thread } : {}),
      seq,
      ...payload,
    });
  }

  function clearTurnStream(taskId: string): void {
    const existing = activeTurns.get(taskId);
    if (!existing) return;
    activeTurns.delete(taskId);
    existing.subscription?.dispose();
    emitStream(existing, { kind: "clear" });
  }

  function handleTaskStreamEvent(active: ActiveTurnStream, event: OrvletStreamEvent): void {
    // Ignore nested subagent events so only the room bot's own reply & steps appear in Work Chat.
    if ("parentToolUseId" in event && event.parentToolUseId) return;

    if (event.type === "agent_message_chunk") {
      if (!event.content) return;
      active.lastStep = "Writing reply";
      emitStream(active, { kind: "delta", text: event.content, step: "Writing reply" });
      return;
    }

    if (event.type === "tool_call_update" && event.status === "completed" && isTeamChannelTool(event.toolName, event.kind)) {
      // The bot just published to board.jsonl via TeamChannel: clear pre-post partial text and
      // push the persisted room snapshot right away so the message never appears twice.
      active.lastStep = undefined;
      emitStream(active, { kind: "clear" });
      void refreshBoard(active.turn.dir, active.turn.workspaceKey);
      return;
    }

    if (event.type === "permission_request" || event.type === "permission_response") {
      const step = formatTeamRoomLiveStep(event);
      if (step && step !== active.lastStep) {
        active.lastStep = step;
        emitStream(active, { kind: "step", step });
      }
      void refreshBoard(active.turn.dir, active.turn.workspaceKey);
      return;
    }

    const step = formatTeamRoomLiveStep(event);
    if (step && step !== active.lastStep) {
      active.lastStep = step;
      emitStream(active, { kind: "step", step });
    }
  }

  function watchTurnStream(turn: WatchedRoomTurn): void {
    trackedBoards.set(turn.dir, turn.workspaceKey);
    if (hasChangeListeners) ensureWatcher(turn.dir, turn.workspaceKey);
    const previous = activeTurns.get(turn.taskId);
    if (previous) {
      previous.subscription?.dispose();
      activeTurns.delete(turn.taskId);
    }
    const active: ActiveTurnStream = { turn, seq: taskSeq.get(turn.taskId) ?? previous?.seq ?? 0 };
    if (deps.tasks.onDynamicTaskEvent) {
      active.subscription = deps.tasks.onDynamicTaskEvent({
        workspacePath: turn.workspacePath,
        ...(turn.workspaceIdentity ? { workspaceIdentity: turn.workspaceIdentity } : {}),
        taskId: turn.taskId,
        deliveryKind: "continuous",
      })((event) => {
        if (activeTurns.get(turn.taskId) !== active) return;
        handleTaskStreamEvent(active, event);
      });
    }
    activeTurns.set(turn.taskId, active);
  }

  return {
    onDidChangeTeamRooms: changed.event,
    onDidStreamTeamRoom: streamed.event,
    trackBoard(dir, workspaceKey) {
      trackedBoards.set(dir, workspaceKey);
      if (hasChangeListeners) ensureWatcher(dir, workspaceKey);
    },
    publishSnapshot,
    refreshBoard,
    watchTurnStream,
    clearTurnStream,
  };
}
