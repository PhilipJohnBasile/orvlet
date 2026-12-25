// Warnings viewer (specs/tui-warnings-viewer.md): the collected session warnings, and the pure key
// rules of the viewer. Presentation state only; the runtime owns the events. No I/O.
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import {
  TUI_WARNINGS_DISMISSED_LIMIT,
  TUI_WARNINGS_KEPT_LIMIT,
  type TuiStoredWarning,
  type TuiWarningsState,
} from "@orvlet/contracts";
import { asRecord, numberField, stringField } from "./state.js";

export const MAX_TUI_WARNINGS = 100;

export interface TuiWarning {
  id: string;
  severity: "info" | "warning";
  summary: string;
  detail: string;
  kept: boolean;
}

export interface TuiWarningsViewer {
  selected: number;
  expanded: readonly string[];
  /** Warning ids in the list when the viewer opened: the ones closing dismisses (unless kept). */
  reviewed: readonly string[];
}

export interface TuiWarningKey {
  name: string;
  ctrl?: boolean;
  meta?: boolean;
  sequence?: string;
}

export interface TuiWarningsKeyResult {
  warnings: readonly TuiWarning[];
  /** undefined once the viewer closed. */
  viewer: TuiWarningsViewer | undefined;
  /** False when the key means nothing to the viewer (it is still swallowed while open). */
  used: boolean;
}

/** The warning a `model_anomaly_warning` event stands for; other events give undefined. */
export function warningFromEvent(event: SessionEvent): TuiWarning | undefined {
  if (event.type !== SessionEventType.ModelAnomalyWarning) return undefined;
  const payload = asRecord(event.payload);
  const category = stringField(payload, "category");
  const count = numberField(payload, "observedCount");
  const limit = numberField(payload, "threshold");
  const tool = stringField(payload, "toolName");
  const amount = count === undefined ? "" : limit === undefined ? ` (${count})` : ` (${count}, limit ${limit})`;
  let summary: string;
  switch (category) {
    case "tool_call_budget":
      summary = `The model made many tool calls this turn${amount}.`;
      break;
    case "repeated_tool_call":
      summary = `The model repeated ${tool ? `the ${tool} tool call` : "a tool call"}${amount}.`;
      break;
    case "provider_finish_mismatch":
      summary = "The provider's finish reason did not match the response.";
      break;
    case "malformed_tool_call":
      summary = "The model sent a malformed tool call.";
      break;
    default:
      summary = "The runtime reported a model anomaly.";
  }
  const injected = payload.warningInjected === true;
  return {
    id: String(event.id),
    severity: payload.severity === "info" ? "info" : "warning",
    summary,
    detail: injected
      ? "Orvlet also reminded the model to change course. The turn continues."
      : "Orvlet only noted it; the model was not told. The turn continues.",
    kept: false,
  };
}

/** Appends a warning once per id; at the cap the oldest unkept (else oldest) one is dropped. */
export function addWarning(list: readonly TuiWarning[], warning: TuiWarning): readonly TuiWarning[] {
  if (list.some((entry) => entry.id === warning.id)) return list;
  const next = [...list, warning];
  if (next.length <= MAX_TUI_WARNINGS) return next;
  const drop = next.findIndex((entry) => !entry.kept);
  next.splice(drop === -1 ? 0 : drop, 1);
  return next;
}

export function openWarningsViewer(list: readonly TuiWarning[]): TuiWarningsViewer | undefined {
  if (list.length === 0) return undefined;
  return { selected: 0, expanded: [], reviewed: list.map((entry) => entry.id) };
}

/** The viewer's keys: Up/Down/Home/End choose, Enter/Space expand, k keep, d dismiss, Esc/q close. */
export function handleWarningsKey(
  list: readonly TuiWarning[],
  viewer: TuiWarningsViewer,
  key: TuiWarningKey,
): TuiWarningsKeyResult {
  const unused = { warnings: list, viewer, used: false };
  if (key.ctrl || key.meta) return unused;
  const chosen = list[viewer.selected];
  const move = (selected: number): TuiWarningsKeyResult => ({
    warnings: list,
    viewer: { ...viewer, selected: Math.max(0, Math.min(list.length - 1, selected)) },
    used: true,
  });
  switch (key.name) {
    case "up":
      return move(viewer.selected - 1);
    case "down":
      return move(viewer.selected + 1);
    case "home":
      return move(0);
    case "end":
      return move(list.length - 1);
    case "return":
    case "enter":
    case "linefeed":
    case "space": {
      if (!chosen) return unused;
      const open = viewer.expanded.includes(chosen.id);
      const expanded = open ? viewer.expanded.filter((id) => id !== chosen.id) : [...viewer.expanded, chosen.id];
      return { warnings: list, viewer: { ...viewer, expanded }, used: true };
    }
    case "k": {
      if (!chosen) return unused;
      const warnings = list.map((entry) => (entry.id === chosen.id ? { ...entry, kept: !entry.kept } : entry));
      return { warnings, viewer, used: true };
    }
    case "d": {
      if (!chosen || chosen.kept) return unused;
      const warnings = list.filter((entry) => entry.id !== chosen.id);
      return {
        warnings,
        viewer: warnings.length === 0 ? undefined : { ...viewer, selected: Math.min(viewer.selected, warnings.length - 1) },
        used: true,
      };
    }
    case "escape":
    case "q":
      return { warnings: dismissReviewed(list, viewer), viewer: undefined, used: true };
    default:
      return unused;
  }
}

/** Closing: drops the reviewed warnings that are not kept. */
export function dismissReviewed(list: readonly TuiWarning[], viewer: TuiWarningsViewer): readonly TuiWarning[] {
  return list.filter((entry) => entry.kept || !viewer.reviewed.includes(entry.id));
}

export function warningsStatus(count: number): string {
  return `${count} warning${count === 1 ? "" : "s"}. Type /warnings to review.`;
}

/** The kept warnings and dismissed ids to store; kept warnings keep their display text only. */
export function warningsStateToStore(
  list: readonly TuiWarning[],
  dismissed: readonly string[],
): TuiWarningsState {
  return {
    kept: list
      .filter((entry) => entry.kept)
      .slice(-TUI_WARNINGS_KEPT_LIMIT)
      .map(({ id, severity, summary, detail }): TuiStoredWarning => ({ id, severity, summary, detail })),
    dismissed: [...new Set(dismissed)].slice(-TUI_WARNINGS_DISMISSED_LIMIT),
  };
}

/** Restores kept warnings at start, oldest first; they stay marked kept. */
export function warningsFromStore(state: TuiWarningsState | undefined): readonly TuiWarning[] {
  if (!state) return [];
  return state.kept
    .slice(-TUI_WARNINGS_KEPT_LIMIT)
    .map((entry) => ({
      id: entry.id,
      severity: entry.severity,
      summary: entry.summary,
      detail: entry.detail,
      kept: true,
    }));
}
