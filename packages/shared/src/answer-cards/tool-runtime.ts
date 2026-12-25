// State, actions and timers of `tool` answer cards (specs/answer-tools.md, "Actions" and "Timers").
// Pure; tool-model.ts validates the record and re-exports this module.
import {
  evaluateToolExpression,
  isToolValue,
  toolDisplayText,
  toolValueKind,
  type ToolScope,
  type ToolValue,
  type ToolFunctionResolver,
} from "./tool-functions.js";

export const TOOL_MAX_STATE_BYTES = 32 * 1024;
export const TOOL_FOLLOW_UP_MAX_CHARS = 2_000;

export type ToolAction =
  | { set: string; to: unknown }
  | { reset: string }
  | { copy: unknown }
  | { followUp: unknown };

/** The parts of a validated card the runtime reads. */
export interface ToolCardState {
  state?: Array<{ name: string; value: unknown }>;
  seed?: number;
}

// ---- state ------------------------------------------------------------------------------------

export function toolDefaults(card: ToolCardState): Record<string, ToolValue> {
  return Object.fromEntries((card.state ?? []).map((entry) => [entry.name, entry.value as ToolValue]));
}

/** Stored values re-checked against the declared kinds; anything else falls back to its default. */
export function toolValues(card: ToolCardState, stored: unknown): Record<string, ToolValue> {
  const values = toolDefaults(card);
  if (typeof stored !== "object" || stored === null) return values;
  for (const name of Object.keys(values)) {
    const candidate = (stored as Record<string, unknown>)[name];
    if (Object.hasOwn(stored, name) && isToolValue(candidate) && toolValueKind(candidate) === toolValueKind(values[name])) values[name] = candidate;
  }
  return values;
}

export function toolScope(
  card: ToolCardState,
  values: Record<string, ToolValue>,
  item?: ToolValue,
  index?: number,
  functions?: ToolFunctionResolver,
): ToolScope {
  return {
    values,
    seed: card.seed ?? 1,
    ...(item === undefined ? {} : { item }),
    ...(index === undefined ? {} : { index }),
    ...(functions === undefined ? {} : { functions }),
  };
}

export type ToolEffect = { copy: string } | { followUp: string };
export type ToolActionResult = { ok: true; values: Record<string, ToolValue>; effects: ToolEffect[] } | { ok: false; reason: string };

/** Runs a button's actions in order against one copy of the state; any failure changes nothing. */
export function runToolActions(
  card: ToolCardState,
  current: Record<string, ToolValue>,
  actions: readonly ToolAction[],
  functions?: ToolFunctionResolver,
): ToolActionResult {
  const defaults = toolDefaults(card);
  const values = { ...current };
  const effects: ToolEffect[] = [];
  for (const action of actions) {
    if ("set" in action) {
      const next = evaluateToolExpression(action.to, toolScope(card, values, undefined, undefined, functions));
      if (next === undefined || toolValueKind(next) !== toolValueKind(defaults[action.set])) return { ok: false, reason: "That action could not run with these values." };
      values[action.set] = next;
    } else if ("reset" in action) {
      if (action.reset === "all") Object.assign(values, defaults);
      else values[action.reset] = defaults[action.reset]!;
    } else {
      const key = "copy" in action ? "copy" : "followUp";
      const result = evaluateToolExpression((action as Record<string, unknown>)[key], toolScope(card, values, undefined, undefined, functions));
      const text = result === undefined ? "" : toolDisplayText(result).trim();
      if (!text) return { ok: false, reason: "That action could not run with these values." };
      if (key === "followUp" && (text.length > TOOL_FOLLOW_UP_MAX_CHARS || !/^[\p{L}\p{N}]/u.test(text) || text.includes("://") || text.includes("](")))
        return { ok: false, reason: "That follow-up cannot be drafted: it must start with a letter or digit, have no links and stay under 2,000 characters." };
      effects.push(key === "copy" ? { copy: text } : { followUp: text });
    }
  }
  if (new TextEncoder().encode(JSON.stringify(values)).byteLength > TOOL_MAX_STATE_BYTES) return { ok: false, reason: "That action would make the tool's state larger than 32 KiB." };
  return { ok: true, values, effects };
}

// ---- timers -----------------------------------------------------------------------------------

export interface ToolTimerState {
  running: boolean;
  /** Epoch ms when the current run started; null when paused or reset. */
  startedAt: number | null;
  /** Elapsed ms before the current run. */
  elapsedMs: number;
  /** Whether onDone already ran for this finish. */
  doneHandled?: boolean;
}

export const TOOL_STOPWATCH_MAX_MS = 86_400_000;

export function toolTimerElapsed(state: ToolTimerState | undefined, now: number): number {
  if (!state) return 0;
  const running = state.running && state.startedAt !== null ? Math.max(0, now - state.startedAt) : 0;
  return Math.min(TOOL_STOPWATCH_MAX_MS, Math.max(0, state.elapsedMs) + running);
}

export type ToolTimerView = { remainingMs: number; elapsedMs: number; done: boolean; phase?: "Work" | "Rest"; round?: number; rounds?: number };

/** What a timer shows at `elapsedMs`; countdowns and intervals stop at their end. */
export function toolTimerView(timer: { mode?: "countdown" | "stopwatch" | "interval"; seconds?: number; work?: number; rest?: number; rounds?: number }, elapsedMs: number): ToolTimerView {
  if (timer.mode === "stopwatch") return { remainingMs: 0, elapsedMs, done: false };
  if (timer.mode === "countdown") {
    const total = (timer.seconds ?? 0) * 1000;
    return { remainingMs: Math.max(0, total - elapsedMs), elapsedMs: Math.min(elapsedMs, total), done: elapsedMs >= total };
  }
  const work = (timer.work ?? 0) * 1000;
  const rest = (timer.rest ?? 0) * 1000;
  const rounds = timer.rounds ?? 1;
  const total = rounds * work + (rounds - 1) * rest;
  if (elapsedMs >= total) return { remainingMs: 0, elapsedMs: total, done: true, phase: "Work", round: rounds, rounds };
  const cycle = work + rest;
  const round = Math.floor(elapsedMs / cycle) + 1;
  const into = elapsedMs - (round - 1) * cycle;
  return into < work
    ? { remainingMs: work - into, elapsedMs, done: false, phase: "Work", round, rounds }
    : { remainingMs: cycle - into, elapsedMs, done: false, phase: "Rest", round, rounds };
}

export function formatToolDuration(ms: number): string {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}` : `${minutes}:${String(seconds).padStart(2, "0")}`;
}

