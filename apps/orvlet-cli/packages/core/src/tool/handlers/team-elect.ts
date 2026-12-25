// TeamElect (specs/agent-teams.md, "Election"): measures the candidate models the lead names, one
// after another, elects the coordinator and the executors from what was measured, and appends the
// election to the project's team board. Asks before it runs: every candidate receives one request.
// Offered only where TeamDispatch is (the task's main agent).
import {
  TEAM_ELECT_TOOL_NAME,
  TeamElectInputJsonSchema,
  TeamElectInputSchema,
  TeamElectOutputJsonSchema,
  TeamElectOutputSchema,
  type TeamElectInput,
  type TeamElectOutput,
} from "@orvlet/contracts";
import {
  TEAM_ELECTION_TTL_MS,
  describeTeamElection,
  electTeamRoles,
  parseTeamModelRef,
  teamModelKey,
  type TeamElection,
  type TeamProbeMeasurement,
} from "@orvlet/shared/team-election";
import { forgetTaskElection, rememberTaskElection } from "./team-election-state.js";
import { TeamBoardBusyError, TeamBoardFullError } from "@orvlet/shared/team-board-node";
import { teamBoardFor } from "./team-board-location.js";
import type { ToolEntry, ToolHandler } from "../types.js";

const MAX_TEAM_ELECT_MODEL_BYTES = 12_000;

const teamElectHandler: ToolHandler = async (input, context) => {
  const parsed = TeamElectInputSchema.parse(input ?? {}) as TeamElectInput;
  const port = context.teamElectionProbePort;
  if (!port) throw new Error("TeamElect is available only in a task's main session.");
  const unavailable: string[] = [];
  const candidates: Array<{ providerId: string; modelId: string }> = [];
  for (const raw of parsed.candidates) {
    const model = parseTeamModelRef(raw);
    if (!model || !port.isAvailable(model)) {
      unavailable.push(raw.trim());
      continue;
    }
    if (!candidates.some((existing) => teamModelKey(existing) === teamModelKey(model))) candidates.push(model);
  }
  const measurements: TeamProbeMeasurement[] = [];
  // One after another: parallel probes would slow each other down on a shared local runtime.
  for (const model of candidates) {
    const measured = await port.probe(model, context.abortSignal ?? new AbortController().signal);
    measurements.push({
      model: measured.model,
      toolCallOk: measured.toolCallOk,
      reasoning: measured.reasoning,
      ...(measured.totalMs === undefined ? {} : { totalMs: Math.round(measured.totalMs) }),
      ...(measured.contextWindow === undefined ? {} : { contextWindow: measured.contextWindow }),
      ...(measured.error === undefined ? {} : { error: measured.error.slice(0, 500) }),
    });
  }
  const roles = electTeamRoles(measurements);
  // Scoped to this task and expiring (specs/agent-teams.md, "Scope and expiry").
  const election: TeamElection = { ...roles, taskId: String(context.sessionId), expiresAt: Date.now() + TEAM_ELECTION_TTL_MS };
  const output: TeamElectOutput = {
    ...(election.coordinator ? { coordinator: teamModelKey(election.coordinator) } : {}),
    executors: election.executors.map(teamModelKey),
    measurements: measurements.map((measurement) => ({
      model: teamModelKey(measurement.model),
      ...(measurement.totalMs === undefined ? {} : { total_ms: measurement.totalMs }),
      tool_call_ok: measurement.toolCallOk,
      ...(measurement.contextWindow === undefined ? {} : { context_window: measurement.contextWindow }),
      reasoning: measurement.reasoning,
      ...(measurement.error === undefined ? {} : { error: measurement.error }),
    })),
    unavailable,
    summary: describeTeamElection(election),
  };
  const current = port.currentModel();
  if (election.coordinator && current && teamModelKey(current) !== teamModelKey(election.coordinator)) {
    output.advice = `The coordinator role fits ${teamModelKey(election.coordinator)}; this task runs on ${teamModelKey(current)}. Only the user can switch the task's model; tell them if planning should move there.`;
  }
  if (!election.coordinator) {
    forgetTaskElection(context.runtimeTaskRegistry ?? context);
    return output;
  }
  rememberTaskElection(context.runtimeTaskRegistry ?? context, election);
  try {
    await teamBoardFor(context).commit({ name: "lead", sessionId: String(context.sessionId) }, [
      { type: "team.elected", election },
    ]);
  } catch (cause) {
    if (cause instanceof TeamBoardFullError) output.stopped = "board_full";
    else if (cause instanceof TeamBoardBusyError) output.stopped = "board_busy";
    else throw cause;
  }
  return output;
};

const TEAM_ELECT_DESCRIPTION = [
  "Measure 2 to 6 candidate models and elect the team's coordinator and executors from the measurements.",
  "",
  "- Each candidate receives one short request (time and whether it makes a correct tool call are measured); the user approves this first.",
  "- Candidates are provider/model ids exactly as ListModels prints them.",
  "- The election applies to this task only, for 12 hours. TeamDispatch then asks the user before it starts workers on the first executor.",
  "- The coordinator is advice: you keep running on the task's model; only the user can switch it.",
].join("\n");

export const teamElectToolEntry: ToolEntry = {
  capability: "Measure candidate models and elect the team's coordinator and executors",
  metadata: {
    name: TEAM_ELECT_TOOL_NAME,
    description: TEAM_ELECT_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 420_000,
    maxOutputBytes: MAX_TEAM_ELECT_MODEL_BYTES,
    sideEffectScope: "network",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: teamElectHandler,
  inputSchema: TeamElectInputJsonSchema,
  outputSchema: TeamElectOutputJsonSchema,
  runtimeInputSchema: TeamElectInputSchema,
  runtimeOutputSchema: TeamElectOutputSchema,
  permission: {
    permission: "network",
    reason: "TeamElect sends one short request to each candidate model, which a cloud provider bills",
    riskLevel: "medium",
    sideEffectScope: "network",
    needsApproval: true,
    // Asks in every mode; an "always" answer covers only this exact candidate list.
    alwaysAsk: true,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName", "input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_TEAM_ELECT_MODEL_BYTES,
    maxModelBytes: MAX_TEAM_ELECT_MODEL_BYTES,
    strategy: "truncate",
    preview: { maxBytes: MAX_TEAM_ELECT_MODEL_BYTES, direction: "head" },
  },
  timeout: { defaultMs: 420_000, maxMs: 420_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "TeamElect was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
