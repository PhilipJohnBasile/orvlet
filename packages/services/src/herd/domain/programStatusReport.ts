// OSC 7501 program status as pane reports (specs/program-status-osc7501.md). Pure: the tracker
// applies the decision to its own report map.
import type { ProgramStatusReport } from "@orvlet/shared/program-status";

/** OSC 7501 reports become explicit pane reports of this source. */
export const PROGRAM_STATUS_REPORT_SOURCE = "osc7501";

export type ProgramPaneState = "idle" | "working" | "blocked" | "done" | "failed";

export interface ProgramPaneReport {
  source: string;
  agent: string;
  state: string;
  message?: string;
  at: number;
}

export type ProgramStatusEvent =
  | { kind: "report"; report: ProgramStatusReport }
  /** A new shell prompt began (OSC 133;A). */
  | { kind: "prompt" }
  /** The user viewed the pane. */
  | { kind: "seen" };

const PROGRAM_STATES: Record<Exclude<ProgramStatusReport["state"], "clear">, ProgramPaneState> = {
  idle: "idle",
  working: "working",
  blocked: "blocked",
  done: "done",
  error: "failed",
};

function oneLine(text: string | undefined): string | undefined {
  const line = text?.split(/\r?\n/u)[0]?.trim();
  return line ? line.slice(0, 200) : undefined;
}

/**
 * What a program status event does to the pane's current report: set a new one, drop a program
 * report (handing the pane back to detection), or nothing. `clear` and a prompt drop only reports of
 * this source; a prompt keeps `done` and `failed`; viewing a `done` report makes it `idle`.
 */
export function programStatusTransition(
  current: ProgramPaneReport | undefined,
  event: ProgramStatusEvent,
  knownAgent: string | undefined,
  at: number,
): { action: "set"; report: ProgramPaneReport & { state: ProgramPaneState } } | { action: "drop" } | { action: "none" } {
  const own = current?.source === PROGRAM_STATUS_REPORT_SOURCE;
  if (event.kind === "seen") {
    return own && current.state === "done" ? { action: "set", report: { ...current, state: "idle" } } : { action: "none" };
  }
  if (event.kind === "prompt") return own && (current.state === "working" || current.state === "blocked") ? { action: "drop" } : { action: "none" };
  const { report } = event;
  if (report.state === "clear") return own ? { action: "drop" } : { action: "none" };
  const message = oneLine(report.msg);
  return {
    action: "set",
    report: { source: PROGRAM_STATUS_REPORT_SOURCE, agent: report.app ?? knownAgent ?? "program", state: PROGRAM_STATES[report.state], ...(message ? { message } : {}), at },
  };
}
