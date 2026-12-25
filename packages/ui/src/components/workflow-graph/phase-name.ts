import { IMPLICIT_PHASE_ID, UNPHASED_PHASE_ID } from "./types.js";
import type { LaneNameFormatter } from "./lane-name.js";

/**
 * The single source of truth for a phase's display name, sharing one set of rules with lane-name.ts:
 * the author's original word takes priority over the localized fallback.
 *
 * The fallback must happen at render time: the projection is a memoized pure function, independent of language; if the document is cached and the user switches
 * language mid-session it would be stale. `unphased` is the only phase that cannot have a `name` — it is not a word written by the author, but
 * "the step before the first one", so its name is always localized.
 */

/** All the input required to build a phase's display name — excluding identity information such as id. */
export interface PhaseNaming {
  id: string;
  /** The name given in the script's `phase("preflight")`; `unphased` has none. */
  name?: string;
}

export function phaseDisplayName(phase: PhaseNaming, formatMessage: LaneNameFormatter): string {
  if (phase.name !== undefined) return phase.name;
  if (phase.id === UNPHASED_PHASE_ID) {
    return formatMessage({ id: "chat.toolCall.workflow.graph.phase.unphased" });
  }
  // The only module without the script's label (participant-model.ts): the whole script is a single phase.
  if (phase.id === IMPLICIT_PHASE_ID) {
    return formatMessage({ id: "chat.toolCall.workflow.graph.phase.workflow" });
  }
  // Unreachable here: every phase outside `unphased` carries an author word id (identity) and is not "non-group" —
  // Calling a named stage a bottom stage is a lie; exposing the id at least makes it checkable.
  return phase.id;
}

/**
 * The displayed stage name `boundGraphText` holds this many characters (per the
 * `CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS` contract); the name at runtime (in the record, the instance's birth mark) is the full
 * name (the reducer clamps itself to the same upper bound).
 */
export const DISPLAY_PHASE_NAME_BOUND = 128;

/**
 * The only rule linking the displayed stage name ↔ the running stage name is exact matching;
 * the displayed name is **right-trimmed** — the front line only starts when the trim really happens, otherwise the "planning"
 * misreading of "planned repair" occurs. The timeline's entry record, `currentPhase`, links three places to the instance and shares it.
 *
 * Absence on any side → false: the relationship requires two names; "unnamed" is not a matchable displayed stage
 * (`unphased` / the implicit `workflow`). Its combination with an untouched instance is another rule, clearly handled by `phasesOf`.
 */
export function phaseNameMatches(
  displayName: string | undefined,
  runtimeName: string | undefined,
): boolean {
  if (displayName === undefined || runtimeName === undefined) return false;
  if (displayName === runtimeName) return true;
  return displayName.length >= DISPLAY_PHASE_NAME_BOUND && runtimeName.startsWith(displayName);
}
