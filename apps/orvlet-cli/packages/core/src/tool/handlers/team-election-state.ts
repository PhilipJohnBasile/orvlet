// The election a running task made (specs/agent-teams.md, "Scope and expiry"): kept in memory per
// task runtime (keyed by its runtime task registry), never shared with another task, and ignored
// after it expires. The team board copy is for display only.
import { isTeamElectionActive, type TeamElection } from "@orvlet/shared/team-election";

const elections = new WeakMap<object, TeamElection>();

export function rememberTaskElection(key: object, election: TeamElection): void {
  elections.set(key, election);
}

/** A re-election that elected nothing clears the task's previous election. */
export function forgetTaskElection(key: object): void {
  elections.delete(key);
}

/** The task's own election when it still applies, else undefined. */
export function activeTaskElection(key: object | undefined, taskId: string | undefined, now: number = Date.now()): TeamElection | undefined {
  if (!key || !taskId) return undefined;
  const election = elections.get(key);
  return election && isTeamElectionActive(election, taskId, now) ? election : undefined;
}

/** Whether the executor an approval named is still the first executor of the task's active election. */
export function approvedExecutorStillActive(
  approved: { provider: string; model: string },
  key: object | undefined,
  taskId: string | undefined,
  now: number = Date.now(),
): boolean {
  const active = activeTaskElection(key, taskId, now)?.executors[0];
  return Boolean(active && active.providerId === approved.provider && active.modelId === approved.model);
}
