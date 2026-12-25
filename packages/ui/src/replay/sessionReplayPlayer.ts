// Player of a session replay (specs/session-replay.md). Pure: the state machine, the step interval
// and the export helpers. The dialog owns the timer; nothing here reaches a task, a tool or a model.
import {
  mapSessionReplayStrings,
  type SessionReplay,
  type SessionReplayStep,
} from "@orvlet/shared/session-replay";
import { redactExportText } from "@/lib/conversationExport.js";

export const REPLAY_SPEEDS = [0.5, 1, 2, 4] as const;
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number];

export interface ReplayPlayerState {
  /** Index of the current step; -1 before the first. */
  position: number;
  total: number;
  playing: boolean;
  speed: ReplaySpeed;
}

export type ReplayPlayerAction =
  | { type: "load"; total: number }
  | { type: "play" }
  | { type: "pause" }
  | { type: "toggle" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "restart" }
  | { type: "end" }
  | { type: "seek"; position: number }
  | { type: "speed"; speed: ReplaySpeed }
  | { type: "tick" };

export function initialReplayPlayerState(total = 0): ReplayPlayerState {
  return { position: total > 0 ? 0 : -1, total, playing: false, speed: 1 };
}

function clamp(position: number, total: number): number {
  if (total <= 0) return -1;
  return Math.min(Math.max(position, 0), total - 1);
}

export function replayPlayerReducer(state: ReplayPlayerState, action: ReplayPlayerAction): ReplayPlayerState {
  const last = state.total - 1;
  switch (action.type) {
    case "load":
      return { ...initialReplayPlayerState(action.total), speed: state.speed };
    case "play":
      if (state.total === 0) return state;
      // Playing from the end starts over.
      return { ...state, playing: true, position: state.position >= last ? 0 : state.position };
    case "pause":
      return state.playing ? { ...state, playing: false } : state;
    case "toggle":
      return replayPlayerReducer(state, { type: state.playing ? "pause" : "play" });
    case "next":
      return { ...state, playing: false, position: clamp(state.position + 1, state.total) };
    case "previous":
      return { ...state, playing: false, position: clamp(state.position - 1, state.total) };
    case "restart":
      return { ...state, playing: false, position: clamp(0, state.total) };
    case "end":
      return { ...state, playing: false, position: clamp(last, state.total) };
    case "seek":
      return { ...state, playing: false, position: clamp(Math.round(action.position), state.total) };
    case "speed":
      return REPLAY_SPEEDS.includes(action.speed) ? { ...state, speed: action.speed } : state;
    case "tick": {
      if (!state.playing) return state;
      if (state.position >= last) return { ...state, playing: false };
      const position = state.position + 1;
      return { ...state, position, playing: position < last };
    }
  }
}

const BASE_INTERVAL_MS = 1_200;
const MAX_INTERVAL_MS = 3_000;

function stepTextLength(step: SessionReplayStep): number {
  switch (step.kind) {
    case "user":
    case "assistant":
      return step.text.length;
    case "tool":
      return Math.min(step.output.length, 2_000);
    case "diff":
      return step.files.reduce((sum, file) => sum + file.lines.length * 20, 0);
    default:
      return 0;
  }
}

/** How long the player stays on a step before the next one, at the given speed. */
export function replayStepIntervalMs(step: SessionReplayStep | undefined, speed: ReplaySpeed): number {
  const length = step ? stepTextLength(step) : 0;
  const atOneX = Math.min(MAX_INTERVAL_MS, BASE_INTERVAL_MS + Math.floor(length / 400) * 200);
  return Math.round(atOneX / speed);
}

/** Every string redacted with the conversation export's rules; the file says so. */
export function redactSessionReplay(replay: SessionReplay): SessionReplay {
  return { ...mapSessionReplayStrings(replay, redactExportText), redacted: true };
}

export function sessionReplayFileName(title: string, date: Date): string {
  const slug =
    title
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 60)
      .replace(/-+$/g, "") || "task";
  return `${slug}-replay-${date.toISOString().slice(0, 10)}.orvlet-replay.json`;
}

export function serializeSessionReplay(replay: SessionReplay): string {
  return `${JSON.stringify(redactSessionReplay(replay), null, 2)}\n`;
}

/** Plain label of a step for the list and screen readers. */
export function describeReplayStep(step: SessionReplayStep): string {
  switch (step.kind) {
    case "user":
      return "You";
    case "assistant":
      return "Assistant";
    case "tool":
      return step.subject ? `${step.toolName} · ${step.subject}` : step.toolName;
    case "diff":
      return `Changes · ${step.files.map((file) => file.path.split("/").pop() ?? file.path).join(", ")}`;
    case "subagent-start":
      return `Subagent started · ${step.agentType}: ${step.title}`;
    case "subagent-end":
      return `Subagent ${step.status} · ${step.agentType}: ${step.title}`;
  }
}
