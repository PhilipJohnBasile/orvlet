/**
 * Engine builds on the Local Host (specs/agent-built-inference-engines.md, "Local Host service,
 * window and agent tool"): the request schemas the window and the agent's `EngineBuild` tool send,
 * validated at the Host boundary, and the protocol request/response of `interaction/engineBuild`.
 * Pure: no I/O. The run records themselves are validated by the engine-builds module.
 */
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

const runId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
const candidateId = runId;
const reason = z.string().trim().min(1).max(1000);

/** The knobs a candidate may change (the module's engine profile; unknown knobs are refused there too). */
export const engineBuildProfileInputSchema = z
  .object({
    contextTokens: z.number().int().min(512).max(131_072).optional(),
    kvBits: z.union([z.literal(16), z.literal(8), z.literal(4)]).optional(),
    kvCacheMode: z.literal("turbo-quant-balanced").optional(),
    prefillChunk: z.number().int().min(32).max(2048).multipleOf(32).optional(),
    compiledGraphs: z.boolean().optional(),
    flashAttention: z.enum(["auto", "on", "off"]).optional(),
    contextShift: z.boolean().optional(),
    fusedDecode: z
      .object({
        headSimdgroups: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16)]).optional(),
        projectionSimdgroups: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8), z.literal(16)]).optional(),
        projectionRows: z.number().int().min(1).max(8).optional(),
        ffnSimdgroups: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8), z.literal(16)]).optional(),
        ffnRows: z.number().int().min(1).max(8).optional(),
      })
      .strict()
      .optional()
      .describe("Fused one-token decode kernels with this threadgroup tuning ({} = default). The engine generates the Metal source; the agent only picks the tuning."),
  })
  .strict();

export const engineBuildProposalInputSchema = z
  .object({
    rationale: z.string().trim().min(1).max(4000),
    profile: engineBuildProfileInputSchema,
    techniques: z.array(z.string().trim().min(1).max(200)).max(32).default([]),
    rejectedAlternatives: z.array(z.string().trim().min(1).max(500)).max(32).default([]),
    parentCandidateId: candidateId.optional(),
  })
  .strict();
export type EngineBuildProposalInput = z.infer<typeof engineBuildProposalInputSchema>;

/** Defaults the window shows before a run is created; the user can change the prompts. */
export const ENGINE_BUILD_DEFAULT_WORKLOADS = [
  { id: "short-answer", prompt: "In one sentence, what are the three primary colors of light? /no_think", maxTokens: 48, repetitions: 3, warmups: 1, concurrency: 1, mode: "resident" },
  { id: "list-steps", prompt: "List four short steps to make a cup of tea. /no_think", maxTokens: 96, repetitions: 3, warmups: 1, concurrency: 1, mode: "resident" },
] as const;
export const ENGINE_BUILD_DEFAULT_CRITERIA = {
  exactness: "exact",
  maxDriftFraction: 0,
  requireRepeatable: true,
  maxPeakMemoryBytes: 8 * 2 ** 30,
  minDecodeFractionOfBaseline: 0.9,
} as const;
export const ENGINE_BUILD_DEFAULT_BUDGETS = {
  maxCandidates: 4,
  maxAttempts: 12,
  attemptDeadlineSeconds: 300,
  allowDownloads: false,
  allowPaidModels: false,
} as const;

const workspace = {
  workspacePath: z.string().min(1).max(4096),
  workspaceIdentity: z.string().max(4096).optional(),
};

export const engineBuildHostRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("listRuns") }).strict(),
  z.object({ op: z.literal("getRun"), runId }).strict(),
  z
    .object({
      op: z.literal("createRun"),
      ...workspace,
      modelPath: z.string().trim().min(1).max(4096),
      contextTokens: z.number().int().min(512).max(131_072).default(4096),
      prompts: z.array(z.string().trim().min(1).max(32_000)).min(1).max(4).optional(),
    })
    .strict(),
  z.object({ op: z.literal("proposeCandidate"), runId, proposal: engineBuildProposalInputSchema }).strict(),
  z.object({ op: z.literal("evaluate"), runId, candidateId }).strict(),
  z.object({ op: z.literal("cancelEvaluation"), runId }).strict(),
  z.object({ op: z.literal("seal"), runId, candidateId }).strict(),
  z.object({ op: z.literal("select"), runId, candidateId }).strict(),
  z.object({ op: z.literal("serve"), runId }).strict(),
  z.object({ op: z.literal("chat"), runId, prompt: z.string().trim().min(1).max(8000), maxTokens: z.number().int().min(1).max(512).default(64) }).strict(),
  z.object({ op: z.literal("stopServing"), runId }).strict(),
  // Registers the served package as an Orvlet model provider (a user action; specs/agent-built-inference-engines.md).
  z.object({ op: z.literal("useAsProvider"), runId }).strict(),
  z.object({ op: z.literal("stop"), runId, reason }).strict(),
  z.object({ op: z.literal("resume"), runId, reason }).strict(),
]);
export type EngineBuildHostRequest = z.input<typeof engineBuildHostRequestSchema>;

/** What the agent's EngineBuild tool may ask (never create, select, serve, stop or resume). */
export const engineBuildAgentRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status"), runId: runId.optional() }).strict(),
  z.object({ action: z.literal("propose_candidate"), runId, proposal: engineBuildProposalInputSchema }).strict(),
  z.object({ action: z.literal("evaluate"), runId, candidateId }).strict(),
  /** Sent by the tool's port when its call is cancelled while `evaluate` waits. */
  z.object({ action: z.literal("cancel"), runId }).strict(),
]);
export type EngineBuildAgentRequest = z.input<typeof engineBuildAgentRequestSchema>;

export const orvletEngineBuildRequestParamsSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    sessionId: z.string().min(1).max(256),
    /** The agent's name, recorded as the candidate author `agent:<name>`. */
    agentName: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/u),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    request: engineBuildAgentRequestSchema,
  })
  .strict();
export type OrvletEngineBuildRequestParams = z.infer<typeof orvletEngineBuildRequestParamsSchema>;

export const orvletEngineBuildResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), text: z.string().max(64_000) }).strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string().max(4000) }).strict(),
]);
export type OrvletEngineBuildResponse = z.infer<typeof orvletEngineBuildResponseSchema>;

/** Renderer-facing run summary and view (the records are the module's; only what the window shows). */
export interface EngineBuildRunSummaryView {
  runId: string;
  createdAt: string;
  modelPath: string;
  status: "active" | "stopped";
  candidates: number;
  selectedCandidateId?: string;
}

export interface EngineBuildCandidateView {
  candidateId: string;
  kind: "baseline" | "candidate";
  author: string;
  rationale: string;
  profile: Record<string, unknown>;
  segment: number;
  /** Last attempt status for this candidate; `interrupted` when a reserved attempt has no running job. */
  attempt?: "passed" | "failed" | "cancelled" | "timed_out" | "running" | "interrupted";
  attemptError?: string;
  eligible?: boolean;
  gates?: Record<string, { passed: boolean; detail: string }>;
  medianDecodeTokensPerSecond?: number;
  decodeVersusBaseline?: number;
  sealed?: boolean;
  packageDigest?: string;
}

export interface EngineBuildRunView {
  runId: string;
  createdAt: string;
  status: "active" | "stopped";
  modelPath: string;
  checkpointDigest: string;
  engineSha256: string;
  chip: string;
  decodeCeilingTokensPerSecond: number;
  workloads: { id: string; prompt: string; maxTokens: number; repetitions: number }[];
  budgets: { maxCandidates: number; maxAttempts: number; attemptsUsed: number };
  segments: { index: number; reason: string; stopReason?: string }[];
  candidates: EngineBuildCandidateView[];
  selection?: { candidateId: string; packageDigest: string; selectedAt: string };
  evaluating?: { candidateId: string; startedAt: string };
  serving?: { candidateId: string; baseUrl: string; modelId: string };
  /** The model provider this run was registered as (`useAsProvider`), when it exists. */
  provider?: { providerId: string; providerName: string };
}

export type EngineBuildHostResult =
  | { op: "listRuns"; available: boolean; reason?: string; runs: EngineBuildRunSummaryView[] }
  | { op: Exclude<EngineBuildHostRequest["op"], "listRuns" | "chat">; run: EngineBuildRunView }
  | { op: "chat"; run: EngineBuildRunView; text: string; finishReason: string };
