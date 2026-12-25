// ============================================================
// EngineBuild Tool Handler (specs/agent-built-inference-engines.md)
// ============================================================
// Reads this workspace's engine-build runs, proposes engine-profile candidates and evaluates them,
// through the owning Host. The Host records the agent as the candidate's author and never lets the
// agent create, select, serve, stop or resume a run.

import {
  ENGINE_BUILD_TOOL_NAME,
  EngineBuildInputJsonSchema,
  EngineBuildInputSchema,
  EngineBuildOutputJsonSchema,
  EngineBuildOutputSchema,
  EngineBuildUnavailableError,
  type EngineBuildOutput,
  type EngineBuildPortRequest,
  type ModelMessageContent,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

/** An evaluation loads the model and runs every frozen workload; the run's own deadline bounds it. */
const ENGINE_BUILD_TIMEOUT_MS = 30 * 60_000;
const ENGINE_BUILD_MODEL_BYTES = 32_000;

const ENGINE_BUILD_DESCRIPTION = [
  "Works on this workspace's engine-build runs: bespoke Orvlet Engine profiles for one local checkpoint, compared against the run's baseline on frozen workloads.",
  "",
  "- status: list this workspace's runs, or show one run (runId) with every candidate's attempt, gates (correctness, repeatability, quality, resource, performance) and decode speed.",
  "- propose_candidate: add a candidate to runId with a rationale and an engine profile (contextTokens, kvBits, kvCacheMode, prefillChunk, compiledGraphs, flashAttention, contextShift, fusedDecode: {headSimdgroups, projectionSimdgroups, projectionRows, ffnSimdgroups, ffnRows} for the generated fused-decode kernels; {} is the default tuning). Budgets and duplicate profiles are refused.",
  "- evaluate: measure candidateId (the baseline first: `baseline`) on the frozen workloads; this loads the model and can take minutes.",
  "",
  "Only the user creates runs and selects, serves, stops or resumes them (Settings > Model library > Engine builds).",
].join("\n");

function portRequest(input: ReturnType<typeof EngineBuildInputSchema.parse>): EngineBuildPortRequest {
  switch (input.action) {
    case "status":
      return { action: "status", ...(input.runId ? { runId: input.runId } : {}) };
    case "propose_candidate":
      if (!input.runId || !input.rationale || !input.profile) throw new Error("propose_candidate needs runId, rationale and profile.");
      return {
        action: "propose_candidate",
        runId: input.runId,
        proposal: {
          rationale: input.rationale,
          profile: input.profile,
          techniques: input.techniques ?? [],
          rejectedAlternatives: input.rejectedAlternatives ?? [],
          ...(input.parentCandidateId ? { parentCandidateId: input.parentCandidateId } : {}),
        },
      };
    case "evaluate":
      if (!input.runId || !input.candidateId) throw new Error("evaluate needs runId and candidateId.");
      return { action: "evaluate", runId: input.runId, candidateId: input.candidateId };
  }
}

/** The author name the Host records: `agent:orvlet` plus the model id when it fits the author syntax. */
export function engineBuildAgentName(modelId: string | undefined): string {
  const suffix = (modelId ?? "").replace(/[^A-Za-z0-9._-]/gu, "-").replace(/^-+|-+$/gu, "");
  return suffix ? `orvlet.${suffix}`.slice(0, 64) : "orvlet";
}

const engineBuildHandler: ToolHandler = async (input, context) => {
  const parsed = EngineBuildInputSchema.parse(input);
  const base = { action: parsed.action, text: "" };
  const port = context.engineBuildPort;
  if (!port) return { ...base, status: "unavailable", error: "Engine builds are not available in this session." } satisfies EngineBuildOutput;
  try {
    const text = await port.request({
      sessionId: String(context.sessionId),
      agentName: engineBuildAgentName(context.model?.modelId),
      request: portRequest(parsed),
      abortSignal: context.abortSignal,
    });
    return { status: "success", action: parsed.action, text } satisfies EngineBuildOutput;
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    if (error instanceof EngineBuildUnavailableError) return { ...base, status: "unavailable", error: error.message } satisfies EngineBuildOutput;
    return { ...base, status: "failed", error: error instanceof Error ? error.message : String(error) } satisfies EngineBuildOutput;
  }
};

export function formatEngineBuildModelContent(output: unknown): ModelMessageContent {
  const parsed = EngineBuildOutputSchema.safeParse(output);
  if (!parsed.success) return "EngineBuild returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "success") return `EngineBuild ${data.status === "unavailable" ? "is unavailable" : "failed"}: ${data.error ?? "unknown error"}`;
  return data.text;
}

export const engineBuildToolEntry: ToolEntry = {
  capability: "Propose and evaluate engine-profile candidates in this workspace's engine-build runs",
  metadata: {
    name: ENGINE_BUILD_TOOL_NAME,
    description: ENGINE_BUILD_DESCRIPTION,
    modelInstructions: [
      "Use EngineBuild when the user asks you to make a local model faster on this Mac: read the run (status), evaluate the baseline first, propose candidates with a rationale, evaluate them, and report which candidates are eligible. Leave selection and serving to the user.",
    ],
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: ENGINE_BUILD_TIMEOUT_MS,
    maxOutputBytes: ENGINE_BUILD_MODEL_BYTES,
    sideEffectScope: "system",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: engineBuildHandler,
  formatModelContent: formatEngineBuildModelContent,
  inputSchema: EngineBuildInputJsonSchema,
  outputSchema: EngineBuildOutputJsonSchema,
  runtimeInputSchema: EngineBuildInputSchema,
  runtimeOutputSchema: EngineBuildOutputSchema,
  permission: {
    permission: "engine_build",
    reason: "EngineBuild records candidates and runs the local Orvlet Engine on this Mac",
    riskLevel: "medium",
    sideEffectScope: "system",
    needsApproval: true,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: ENGINE_BUILD_MODEL_BYTES,
    maxModelBytes: ENGINE_BUILD_MODEL_BYTES,
    strategy: "truncate",
    preview: { maxBytes: ENGINE_BUILD_MODEL_BYTES, direction: "head" },
  },
  timeout: { kind: "timed", defaultMs: ENGINE_BUILD_TIMEOUT_MS, maxMs: ENGINE_BUILD_TIMEOUT_MS, allowCallOverride: false },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "EngineBuild was cancelled; a running evaluation is cancelled with it",
  },
  trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
};
