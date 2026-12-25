// The probe behind TeamElect (specs/agent-teams.md, "Election"): one short request per candidate
// model, measured, not assumed. It is an ordinary single-attempt workspace request of the task
// (credentials, usage and cost handled like any request). Never throws for a failed probe.

import {
  ModelRetryBudget,
  getCurrentModelInvocationContext,
  runWithModelInvocationContext,
  type ModelSelection,
  type TeamElectionProbePort,
  type TeamElectionProbeResult,
} from "@orvlet/contracts";
import {
  TEAM_ELECTION_PROBE_MAX_OUTPUT_TOKENS,
  TEAM_ELECTION_PROBE_TIMEOUT_MS,
  TEAM_ELECTION_QUERY_SOURCE,
} from "@orvlet/shared/team-election";
import { resolveAdvisorRunSelection } from "./advisor.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { generateWorkspaceText } from "./methods/workspace-generate-text.js";

const PROBE_SYSTEM_PROMPT =
  "You are being timed by Orvlet to choose models for a team. Call the tool `ready` exactly once with {\"ok\": true}. Do not write anything else.";
const PROBE_USER_PROMPT = "Call ready now.";
const NON_REASONING_LEVELS = new Set(["default", "none", "off", "minimal"]);

const READY_TOOL = {
  name: "ready",
  description: "Report that you are ready.",
  inputSchema: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  },
};

function toSelection(model: { providerId: string; modelId: string }): ModelSelection {
  return { providerId: model.providerId, modelId: model.modelId } as ModelSelection;
}

function parseInput(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
}

async function probeModel(
  runtime: AgentRuntimeInternal,
  model: { providerId: string; modelId: string },
  abortSignal: AbortSignal,
): Promise<TeamElectionProbeResult> {
  const entry = runtime.modelCatalogPort
    ?.listModels()
    .find((candidate) => candidate.providerId === model.providerId && candidate.modelId === model.modelId);
  const facts = {
    model: { ...model },
    reasoning: (entry?.reasoningLevels ?? []).some((level) => !NON_REASONING_LEVELS.has(level)),
    ...(entry?.contextWindow ? { contextWindow: entry.contextWindow } : {}),
  };
  const selection = resolveAdvisorRunSelection(runtime, toSelection(model));
  if (!selection) return { ...facts, toolCallOk: false, error: "This model is not available to the task." };
  const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(TEAM_ELECTION_PROBE_TIMEOUT_MS)]);
  const started = Date.now();
  try {
    const result = await runWithModelInvocationContext(
      { ...getCurrentModelInvocationContext(), modelRetryBudget: ModelRetryBudget.Single },
      () =>
        generateWorkspaceText.call(
          runtime,
          {
            selection,
            messages: [
              { role: "system", content: PROBE_SYSTEM_PROMPT },
              { role: "user", content: PROBE_USER_PROMPT },
            ],
            tools: [READY_TOOL as never],
            querySource: TEAM_ELECTION_QUERY_SOURCE,
            maxOutputTokens: TEAM_ELECTION_PROBE_MAX_OUTPUT_TOKENS,
            modelRetryBudget: ModelRetryBudget.Single,
          },
          { abortSignal: signal },
        ),
    );
    const call = (result.toolCalls ?? []).find((candidate) => candidate.name === READY_TOOL.name);
    const toolCallOk = (parseInput(call?.input) as { ok?: unknown } | undefined)?.ok === true;
    return { ...facts, toolCallOk, totalMs: Date.now() - started };
  } catch (error) {
    if (abortSignal.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...facts,
      toolCallOk: false,
      error: signal.aborted ? `no answer within ${TEAM_ELECTION_PROBE_TIMEOUT_MS / 1000} seconds` : `the request failed: ${message.slice(0, 300)}`,
    };
  }
}

export function createTeamElectionProbePort(runtime: AgentRuntimeInternal): TeamElectionProbePort {
  return {
    isAvailable: (model) => resolveAdvisorRunSelection(runtime, toSelection(model)) !== undefined,
    resolveSelection: (model) => resolveAdvisorRunSelection(runtime, toSelection(model)),
    probe: (model, abortSignal) => probeModel(runtime, model, abortSignal),
    currentModel: () => {
      const selection = runtime.getSessionModelSelection();
      return selection ? { providerId: String(selection.providerId), modelId: String(selection.modelId) } : undefined;
    },
  };
}
