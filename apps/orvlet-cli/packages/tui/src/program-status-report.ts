// OSC 7501 program status of the interactive CLI (specs/program-status-osc7501.md). The CLI decides
// once at start whether the terminal reads it; this module turns TUI state changes into reports.
// Messages are fixed and never carry prompts, file contents, model output or error text.
import { formatProgramStatus, type ProgramStatusReport } from "@orvlet/shared/program-status";

export type TuiProgramState = "idle" | "working" | "blocked" | "done" | "error";

const REPORTS: Record<TuiProgramState, ProgramStatusReport> = {
  idle: { state: "idle", app: "orvlet" },
  working: { state: "working", app: "orvlet", msg: "Orvlet is working" },
  blocked: { state: "blocked", kind: "permission", app: "orvlet", msg: "Orvlet needs your approval" },
  done: { state: "done", app: "orvlet", msg: "Orvlet finished the turn" },
  error: { state: "error", app: "orvlet", msg: "The turn failed" },
};

/** The report sequence for a state. Pure. */
export function tuiProgramStatusSequence(state: TuiProgramState): string {
  return formatProgramStatus(REPORTS[state]);
}

/**
 * The state while a turn runs or ends. `ended` is what the end of the last turn reported (done after
 * a result, error after a failure, idle after a cancel); before any turn it is idle. Pure.
 */
export function tuiProgramState(input: { busy: boolean; approvalsWaiting: number; ended: "idle" | "done" | "error" }): TuiProgramState {
  if (input.approvalsWaiting > 0) return "blocked";
  if (input.busy) return "working";
  return input.ended;
}

export interface TuiProgramStatusReporter {
  set(state: TuiProgramState): void;
  /** On exit: a run that is still working or blocked is reported idle. */
  close(): void;
}

/** Sends one report per change through `write`; null when reports are off. */
export function createTuiProgramStatusReporter(enabled: boolean | undefined, write: ((sequence: string) => void) | undefined): TuiProgramStatusReporter | null {
  if (!enabled || !write) return null;
  let current: TuiProgramState | null = null;
  return {
    set(state) {
      if (state === current) return;
      current = state;
      write(tuiProgramStatusSequence(state));
    },
    close() {
      if (current === "working" || current === "blocked") {
        current = "idle";
        write(tuiProgramStatusSequence("idle"));
      }
    },
  };
}
