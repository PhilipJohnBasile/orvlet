// Row 1633: tensor-parallel serving through the authenticated MLX ring
// (specs/orvlet-engine-distributed-tensor-parallel-row-1633.md, "Settings surface").
// Main owns the rank 0 process; the renderer sees only this validated projection: paths, numbers
// and codes. The access key, prompts and answers are never part of it.
import { z } from "zod";
import {
  evaluateDistributedMtpPlan,
  isLinkLocalAddress,
  mlxRingLinkWarnings,
  type DistributedMtpPlanInput,
  type MlxRingLocalInterface,
} from "./orvlet-engine-mlx-ring.js";

const path = z.string().min(1).max(4096);
const finite = z.number().finite();
const count = z.number().int().min(0);

export const tensorParallelBackendSchema = z.enum(["ring", "jaccl"]);
export type TensorParallelBackend = z.infer<typeof tensorParallelBackendSchema>;

export const tensorParallelConfigSchema = z.object({
  /** Row 2399: the default is the authenticated TLS ring; JACCL is an explicit opt-in. */
  backend: tensorParallelBackendSchema.default("ring"),
  /** JACCL only: the user's RDMA device-connectivity matrix file (a JSON rank matrix). */
  jacclDevicesFile: path.optional(),
  /** JACCL only: the TCP side-channel coordinator every rank reaches, <ipv4>:<port>. */
  jacclCoordinator: z.string().min(1).max(255).optional(),
  groupFile: path,
  pskFile: path,
  modelDir: path,
  /** Passes --profile-communication: the per-step compute/collective split. */
  profileCommunication: z.boolean().default(true),
  /** Passes --reference: rank 0 also replays each answer single-process (the single-process baseline). */
  reference: z.boolean().default(false),
}).strict().superRefine((value, context) => {
  if (value.backend === "jaccl") {
    if (!value.jacclDevicesFile) context.addIssue({ code: "custom", path: ["jacclDevicesFile"], message: "JACCL needs the devices matrix file." });
    if (!value.jacclCoordinator) context.addIssue({ code: "custom", path: ["jacclCoordinator"], message: "JACCL needs the coordinator address." });
  } else if (value.jacclDevicesFile || value.jacclCoordinator) {
    context.addIssue({ code: "custom", path: ["backend"], message: "The JACCL options need backend \"jaccl\"." });
  }
});
export type TensorParallelConfig = z.infer<typeof tensorParallelConfigSchema>;

export const tensorParallelRankSchema = z.object({
  rank: count,
  heads: z.array(count).length(2),
  kvHeads: z.array(count).length(2),
  intermediate: z.array(count).length(2),
  holdsEmbeddingAndHead: z.boolean(),
  heldWeightBytes: count,
  peakMemoryBytes: count,
  stepsServed: count,
}).strip();

export const tensorParallelReferenceSchema = z.object({
  tokensCompared: count,
  tokensMatched: count,
  maximumLogitDifference: finite,
  mismatches: z.array(z.object({ step: count, referenceToken: count, distributedToken: count, referenceMargin: finite }).strip()),
  singleProcessPrefillSeconds: finite,
  singleProcessDecodeTokensPerSecond: finite,
}).strip();

/** One `{"event":"request"}` line of rank 0, as Main keeps it. */
export const tensorParallelRunSchema = z.object({
  ok: z.boolean(),
  code: z.string().max(64).optional(),
  strategy: z.string().max(128),
  groupID: z.string().max(128),
  size: count,
  profileCommunication: z.boolean(),
  requestIndex: count,
  promptTokens: count,
  outputTokens: count,
  finishReason: z.string().max(32),
  timeToFirstTokenSeconds: finite,
  decodeTokensPerSecond: finite,
  meanDecodeStepMilliseconds: z.array(finite).max(8),
  steps: count,
  collectives: count,
  collectiveBytes: count,
  ranksAgreeOnHiddenStates: z.boolean(),
  ranks: z.array(tensorParallelRankSchema).max(8),
  reference: tensorParallelReferenceSchema.optional(),
}).strip();
export type TensorParallelRun = z.infer<typeof tensorParallelRunSchema>;

export const tensorParallelLayerShardedRankSchema = z.object({
  rank: count,
  firstLayer: count,
  endLayerExclusive: count,
  holdsEmbeddingAndHead: z.boolean(),
  loadedWeightBytes: count,
  peakMemoryBytes: count,
  stepsServed: count,
}).strip();

/** The layer-sharded baseline: rank 0's `mlx-ring-generate --placement planner` receipt. */
export const tensorParallelLayerShardedSchema = z.object({
  placementSource: z.string().max(32),
  plannerMemoryBytes: z.array(count).max(8).optional(),
  promptTokens: count,
  outputTokens: count,
  timeToFirstTokenSeconds: finite,
  decodeTokensPerSecond: finite,
  /** Column means of [stage compute, control, send, receive wait] ms, prefill excluded. */
  meanDecodeStepMilliseconds: z.array(finite).max(8),
  ranks: z.array(tensorParallelLayerShardedRankSchema).max(8),
  measuredAt: z.string().max(64),
}).strip();
export type TensorParallelLayerSharded = z.infer<typeof tensorParallelLayerShardedSchema>;

export const tensorParallelFailureSchema = z.object({ code: z.string().min(1).max(64), message: z.string().max(2000) }).strict();
export type TensorParallelFailure = z.infer<typeof tensorParallelFailureSchema>;

export const tensorParallelStateSchema = z.object({
  /** stopped: nothing runs. joining: rank 0 started and waits for the ring and its shard. */
  process: z.enum(["unavailable", "stopped", "joining", "serving", "failed"]),
  detail: z.string().max(2000).optional(),
  config: tensorParallelConfigSchema.optional(),
  /** The Engine API origin of the serving rank 0 (loopback). */
  origin: z.string().max(64).optional(),
  model: z.string().max(512).optional(),
  failure: tensorParallelFailureSchema.optional(),
  lastRun: tensorParallelRunSchema.optional(),
  /** The last run's request that carried a single-process reference. */
  singleProcess: z.object({ decodeTokensPerSecond: finite, prefillSeconds: finite, tokensCompared: count, tokensMatched: count,
    maximumLogitDifference: finite }).strict().optional(),
  layerSharded: tensorParallelLayerShardedSchema.optional(),
  /** Plan-preview link warnings (row 2455); advisory only, never block Start serving. */
  linkWarnings: z.array(z.string().max(400)).max(16).optional(),
  baseline: z.object({ state: z.enum(["idle", "running", "failed"]), failure: tensorParallelFailureSchema.optional() }).strict(),
}).strict();
export type TensorParallelState = z.infer<typeof tensorParallelStateSchema>;

export const tensorParallelPromptRequestSchema = z.object({ prompt: z.string().min(1).max(8000), maxTokens: z.number().int().min(1).max(4096) }).strict();
export type TensorParallelPromptRequest = z.infer<typeof tensorParallelPromptRequestSchema>;

export const tensorParallelPromptResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), text: z.string(), outputTokens: count, finishReason: z.string().max(32) }).strict(),
  z.object({ ok: z.literal(false), cancelled: z.boolean(), failure: tensorParallelFailureSchema }).strict(),
]);
export type TensorParallelPromptResult = z.infer<typeof tensorParallelPromptResultSchema>;

/** Codes that end a tensor-parallel request as cancelled (the ring failed or a rank stopped). */
export const TENSOR_PARALLEL_CANCEL_CODES = ["peer_lost", "timeout", "cancelled", "rank_divergence", "config_mismatch"] as const;

/** Extracts the host portion of `<ipv4>:<port>`, `[<ipv6>]:<port>`, or a bare address. */
export function extractEndpointHost(endpoint: string): string | null {
  const trimmed = endpoint.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 1 ? trimmed.slice(1, end) : null;
  }
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    return trimmed.slice(0, firstColon);
  }
  return trimmed;
}

/**
 * Advisory plan-preview link warnings for tensor-parallel serving (row 2455): warns when peers or
 * the JACCL coordinator use a self-assigned link-local address (169.254.0.0/16 or fe80::) or Wi-Fi.
 */
export function tensorParallelLinkWarnings(
  config: Pick<TensorParallelConfig, "backend" | "jacclCoordinator">,
  ranks: ReadonlyArray<{ rank: number; host: string; linkKind?: MlxRingLocalInterface["kind"] }> = [],
  interfaces: readonly MlxRingLocalInterface[] = [],
): string[] {
  const warnings = ranks.length > 0 ? mlxRingLinkWarnings(ranks, interfaces) : [];
  if (config.backend === "jaccl" && config.jacclCoordinator) {
    const host = extractEndpointHost(config.jacclCoordinator);
    if (host) {
      if (isLinkLocalAddress(host)) {
        warnings.push(
          `JACCL coordinator (${host}) uses a self-assigned link-local (169.254.0.0/16 or fe80::) address. Assign a fixed Thunderbolt Bridge address so reconnects do not change the coordinator endpoint.`,
        );
      }
      const lower = host.toLowerCase().split("%")[0];
      const link = interfaces.find((candidate) => candidate.address.toLowerCase().split("%")[0] === lower);
      if (link?.kind === "wifi") {
        warnings.push(
          `JACCL coordinator (${host}) is on this Mac's Wi-Fi (${link.name}). Keep the coordinator on a wired or Thunderbolt Bridge link for reliable distributed setup.`,
        );
      }
    }
  }
  return warnings;
}

/** The plan-preview sentence Settings shows before Start serving (rows 2399 & 2455). */
export function describeTensorParallelPlan(
  config: Pick<TensorParallelConfig, "backend">,
  mtp?: Omit<DistributedMtpPlanInput, "topology">,
): string {
  const mtpDecision = evaluateDistributedMtpPlan({ topology: "tensor-split", ...mtp });
  const transport =
    config.backend === "jaccl"
      ? "Plan: every layer's tensor slices move over JACCL RDMA on a direct Thunderbolt 5 link (requires direct Thunderbolt and macOS RDMA enabled; enable RDMA in Recovery on every Mac, write the JACCL devices matrix, and use macOS 26.2 or later). Orvlet never enables RDMA or changes the network; without the direct link no group forms."
      : "Plan: every layer's tensor slices move over the authenticated TLS ring between the Macs in the group file. Each rank proves the pairing secret inside the group; the ring stays the default and the fallback.";
  return `${transport} ${mtpDecision.summary}`;
}

/** The sentence the Settings group shows for a failure code. */
export function describeTensorParallelFailure(failure: TensorParallelFailure): string {
  const reasons: Readonly<Record<string, string>> = {
    peer_lost: "Peer lost",
    timeout: "A step timed out",
    cancelled: "A rank was stopped",
    rank_divergence: "The ranks disagreed",
    config_mismatch: "The ranks hold different models or plans",
    peer_authentication_failed: "The other Mac rejected the pairing secret",
    group_join_failed: "The ring could not be formed",
  };
  const reason = reasons[failure.code] ?? failure.code;
  return failure.message ? `${reason}: ${failure.message}` : reason;
}
