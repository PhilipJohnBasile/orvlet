import {
  WORKFLOW_RUNS_LIMITS,
  type WorkflowRunPhase,
  type WorkflowRunState,
} from "./workflow-runs.js";

/**
 * `phase-entered` means the control flow has passed
 * a `phase("…")` marker: it lives in the reducer apart from the main document and the parallel observation, for the same reason—the main document's max-lines threshold.
 *
 * Does not touch nodes/actors—markers are not a unit of work. `rounds` takes **max** rather than +1: when the engine resumes and re-runs,
 * it repeats the prefix (no markers) journal, to allow a restructured contract to change; the ordinal is absent (old CLI /
 * missing load) and equals 1, and its relationship to the actors/nodes fields is: reject new entries, update existing entries as usual, cross-boundary facts stay journalled by R;
 * `currentPhase` is not subject to the limit—"control flow is where" is a fact, not something a threshold decides.
 */
/**
 * `run-launched` is the point of the launch ( inputId).
 * It carries only the event attributes; the state does not hold it. Here only the declared phase-name table `phaseNames` is consulted, and `phases` are judged from that declaration.
 * Same pair. Absent or empty table → return the original (only raising the level); the key is not built: the UI draws a hidden spot when it is absent.
 * It happens only once in the same lifetime, so resuming `run-started` is unambiguous, and re-emitting changes nothing.
 *
 * "Running alongside" `phaseAlongside` (the indicator below is the accepted `phaseNames`), therefore
 * it is only read after the name table is present, and is ordered by the length of that table — see {@link readPhaseAlongside}.
 */
export function reduceRunLaunched(
  run: WorkflowRunState,
  payload: Record<string, unknown>,
): WorkflowRunState {
  if (!Array.isArray(payload.phaseNames)) return run;
  const phaseNames: string[] = [];
  for (const raw of payload.phaseNames) {
    if (typeof raw !== "string") continue;
    const name = raw.slice(0, WORKFLOW_RUNS_LIMITS.maxPhaseNameLength);
    if (name.length === 0) continue;
    phaseNames.push(name);
    if (phaseNames.length >= WORKFLOW_RUNS_LIMITS.maxPhases) break;
  }
  if (phaseNames.length === 0) return run;
  const phaseAlongside = readPhaseAlongside(payload.phaseAlongside, phaseNames.length);
  return { ...run, phaseNames, ...(phaseAlongside === undefined ? {} : { phaseAlongside }) };
}

/**
 * The alongside table runs at the same time, and is only called after `phaseNames` has been accepted.
 *
 * The indication is the **accepted** name table, so the whole table is arranged by its length (the shorter load time fills in the numbers), and again the whole table
 * is numbered within `[0, count)`, excluding itself (a phase is not alongside itself), returning the guaranteed order; the number of lines
 * that go below will let the sidebar connect two lines to a non-existent station, so it is better to draw fewer.
 *
 * When there is nothing, it returns `undefined`: the key is not built, the UI shows nothing when absent — the same as `phaseNames` being empty.
 */
function readPhaseAlongside(raw: unknown, count: number): number[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: number[][] = [];
  let any = false;
  for (let index = 0; index < count; index += 1) {
    const entry: unknown = raw[index];
    const indexes: number[] = [];
    if (Array.isArray(entry)) {
      for (const value of entry) {
        if (typeof value !== "number" || !Number.isInteger(value)) continue;
        if (value < 0 || value >= count || value === index) continue;
        if (indexes.includes(value)) continue;
        indexes.push(value);
        if (indexes.length >= WORKFLOW_RUNS_LIMITS.maxPhases) break;
      }
    }
    if (indexes.length > 0) any = true;
    out.push(indexes);
  }
  return any ? out : undefined;
}

export function reducePhaseEntered(
  run: WorkflowRunState,
  payload: Record<string, unknown>,
): WorkflowRunState {
  const raw = typeof payload.name === "string" ? payload.name : undefined;
  const name = raw?.slice(0, WORKFLOW_RUNS_LIMITS.maxPhaseNameLength);
  if (name === undefined || name.length === 0) return run;
  const ordinal =
    typeof payload.ordinal === "number" && Number.isInteger(payload.ordinal) && payload.ordinal > 0
      ? payload.ordinal
      : 1;
  const existing = run.phases ?? [];
  const index = existing.findIndex((phase) => phase.name === name);
  let phases: WorkflowRunPhase[];
  let truncated = run.truncated === true;
  if (index >= 0) {
    const current = existing[index]!;
    phases =
      current.rounds >= ordinal
        ? existing
        : existing.map((phase, i) => (i === index ? { ...phase, rounds: ordinal } : phase));
  } else if (existing.length >= WORKFLOW_RUNS_LIMITS.maxPhases) {
    phases = existing;
    truncated = true;
  } else {
    phases = [...existing, { name, rounds: ordinal }];
  }
  return {
    ...run,
    phases,
    currentPhase: name,
    ...(truncated ? { truncated: true } : {}),
  };
}
