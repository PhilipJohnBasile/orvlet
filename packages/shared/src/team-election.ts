// Election of a team's coordinator and executors (specs/agent-teams.md, "Election"): the measured
// probe of each candidate model, the pure election, and the `team.elected` board event payload.
// Pure: the probe runs in the agent runtime; the board stores the result.
import { z } from "zod";

export const TEAM_ELECTION_MIN_CANDIDATES = 2;
export const TEAM_ELECTION_MAX_CANDIDATES = 6;
export const TEAM_ELECTION_MAX_EXECUTORS = 3;
export const TEAM_ELECTION_PROBE_TIMEOUT_MS = 60_000;
export const TEAM_ELECTION_PROBE_MAX_OUTPUT_TOKENS = 64;
export const TEAM_ELECTION_QUERY_SOURCE = "team_election";
/** The context window that counts as zero strength; each doubling adds one, up to three. */
const BASE_CONTEXT_WINDOW = 32_768;

export const teamModelRefSchema = z
  .object({ providerId: z.string().min(1).max(200), modelId: z.string().min(1).max(400) })
  .strict();
export type TeamModelRef = z.infer<typeof teamModelRefSchema>;

export const teamProbeMeasurementSchema = z
  .object({
    model: teamModelRefSchema,
    totalMs: z.number().int().nonnegative().optional(),
    /** The model called the offered tool `ready` with `{ "ok": true }`. */
    toolCallOk: z.boolean(),
    contextWindow: z.number().int().positive().optional(),
    reasoning: z.boolean(),
    /** Why the probe failed (then the candidate is not eligible). */
    error: z.string().max(500).optional(),
  })
  .strict();
export type TeamProbeMeasurement = z.infer<typeof teamProbeMeasurementSchema>;

/** An election applies for this long, and only in the task that ran it. */
export const TEAM_ELECTION_TTL_MS = 12 * 60 * 60 * 1000;

const teamRolesShape = {
  coordinator: teamModelRefSchema.optional(),
  executors: z.array(teamModelRefSchema).max(TEAM_ELECTION_MAX_EXECUTORS),
  measurements: z.array(teamProbeMeasurementSchema).max(TEAM_ELECTION_MAX_CANDIDATES),
  /** Why nothing was elected. */
  reason: z.string().max(500).optional(),
};
export const teamRolesSchema = z.object(teamRolesShape).strict();
/** The pure election result. */
export type TeamRoles = z.infer<typeof teamRolesSchema>;

/** An election as the board records it: the roles, the task that ran it and its expiry. */
export const teamElectionSchema = z
  .object({
    ...teamRolesShape,
    taskId: z.string().min(1).max(512),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type TeamElection = z.infer<typeof teamElectionSchema>;

/** Whether the election applies to this task now (specs/agent-teams.md, "Scope and expiry"). */
export function isTeamElectionActive(election: Pick<TeamElection, "taskId" | "expiresAt">, taskId: string, now: number): boolean {
  return election.taskId === taskId && now < election.expiresAt;
}

export function teamModelKey(model: TeamModelRef): string {
  return `${model.providerId}/${model.modelId}`;
}

/** `provider/model` as ListModels prints it; the first slash separates them (model ids may contain slashes). */
export function parseTeamModelRef(value: string): TeamModelRef | undefined {
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  const parsed = teamModelRefSchema.safeParse({ providerId: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) });
  return parsed.success ? parsed.data : undefined;
}

/** Coordinator strength: reasoning levels +2, a correct tool call +1, context 0–3. */
export function teamModelStrength(measurement: TeamProbeMeasurement): number {
  const context = measurement.contextWindow
    ? Math.min(3, Math.max(0, Math.log2(measurement.contextWindow / BASE_CONTEXT_WINDOW)))
    : 0;
  return (measurement.reasoning ? 2 : 0) + (measurement.toolCallOk ? 1 : 0) + context;
}

const byTotalTime = (left: TeamProbeMeasurement, right: TeamProbeMeasurement) =>
  (left.totalMs ?? Number.POSITIVE_INFINITY) - (right.totalMs ?? Number.POSITIVE_INFINITY);

/** Pure: the election from the measurements. */
export function electTeamRoles(measurements: readonly TeamProbeMeasurement[]): TeamRoles {
  const eligible = measurements.filter((measurement) => measurement.error === undefined && measurement.totalMs !== undefined);
  if (eligible.length === 0) {
    return {
      executors: [],
      measurements: [...measurements],
      reason: "No candidate answered the probe, so nothing was elected.",
    };
  }
  const toolCapable = eligible.filter((measurement) => measurement.toolCallOk).sort(byTotalTime);
  const executors = (toolCapable.length > 0 ? toolCapable : [...eligible].sort(byTotalTime).slice(0, 1))
    .slice(0, TEAM_ELECTION_MAX_EXECUTORS)
    .map((measurement) => measurement.model);
  const coordinator = [...eligible].sort((left, right) => {
    const strength = teamModelStrength(right) - teamModelStrength(left);
    return strength !== 0 ? strength : byTotalTime(left, right);
  })[0]!.model;
  return { coordinator, executors, measurements: [...measurements] };
}

/** One line per role, for tool results and the board. */
export function describeTeamElection(election: TeamRoles): string {
  if (!election.coordinator) return election.reason ?? "Nothing was elected.";
  const time = (model: TeamModelRef) => {
    const measured = election.measurements.find((measurement) => teamModelKey(measurement.model) === teamModelKey(model));
    return measured?.totalMs !== undefined ? ` (${(measured.totalMs / 1000).toFixed(1)} s)` : "";
  };
  return [
    `Coordinator: ${teamModelKey(election.coordinator)}${time(election.coordinator)}`,
    `Executors: ${election.executors.map((model) => `${teamModelKey(model)}${time(model)}`).join(", ") || "none"}`,
  ].join(" · ");
}
