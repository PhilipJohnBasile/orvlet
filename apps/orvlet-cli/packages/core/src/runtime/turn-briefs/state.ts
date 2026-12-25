import type { TurnBrief, TurnBriefPreferences } from "@orvlet/shared/turn-briefs";
import type { AgentRuntimeInternal } from "../internal.js";

export interface BriefJob {
  controller: AbortController;
  brief?: TurnBrief;
  branchGeneration: number;
  promise?: Promise<void>;
}
export interface BriefState {
  preferences: TurnBriefPreferences;
  automaticDisabled?: boolean;
  jobs: Map<string, BriefJob>;
  records: Map<string, TurnBrief>;
  writes: Promise<void>;
  lastStartedAt: number;
  ownerCheck?: () => Promise<void>;
}
const states = new WeakMap<object, BriefState>();
export function briefState(runtime: object): BriefState {
  let state = states.get(runtime);
  if (!state) {
    state = { preferences: { enabled: false }, jobs: new Map(), records: new Map(), writes: Promise.resolve(), lastStartedAt: 0 };
    states.set(runtime, state);
  }
  return state;
}
export function assertBriefLive(runtime: AgentRuntimeInternal, job: BriefJob): void {
  if (runtime.shuttingDown || job.controller.signal.aborted || job.branchGeneration !== runtime.branchGeneration) {
    throw new DOMException("Turn brief cancelled.", "AbortError");
  }
}

/** Safe policy messages never contain provider output, credentials or source text. */
export class TurnBriefPolicyError extends Error {}
