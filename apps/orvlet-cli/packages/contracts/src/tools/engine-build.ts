import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// EngineBuild (specs/agent-built-inference-engines.md, "Local Host service, window and agent tool"):
// the agent reads its workspace's engine-build runs, proposes engine-profile candidates and evaluates
// them on the run's frozen workloads. Creating, selecting, serving, stopping and resuming stay user
// actions in Settings > Model library > Engine builds.

export const ENGINE_BUILD_TOOL_NAME = "EngineBuild";

const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);

export const EngineBuildProfileSchema = z
  .object({
    contextTokens: contractInteger().min(512).max(131_072).optional().describe("Context window the engine allocates."),
    kvBits: z.union([z.literal(16), z.literal(8), z.literal(4)]).optional().describe("KV cache precision in bits (changes arithmetic)."),
    kvCacheMode: z.literal("turbo-quant-balanced").optional().describe("TurboQuant KV cache (changes arithmetic)."),
    prefillChunk: contractInteger().min(32).max(2048).optional().describe("Prefill chunk size, a multiple of 32."),
    compiledGraphs: z.boolean().optional().describe("Compile and replay the decode graph."),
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

export const EngineBuildInputSchema = z
  .object({
    action: z
      .enum(["status", "propose_candidate", "evaluate"])
      .describe(
        "status: this workspace's runs, or one run (runId) with every candidate's gates and speed. " +
          "propose_candidate: add an engine-profile candidate to runId (rationale and profile required; you are recorded as its author). " +
          "evaluate: measure candidateId on the run's frozen workloads and judge its gates; waits until the attempt settles.",
      ),
    runId: idSchema.optional(),
    candidateId: idSchema.optional().describe("evaluate: the candidate (the baseline is `baseline`)."),
    rationale: z.string().trim().min(1).max(4000).optional().describe("propose_candidate: why this profile should be faster and still pass the gates."),
    profile: EngineBuildProfileSchema.optional().describe("propose_candidate: the engine knobs; an unknown knob is refused."),
    techniques: z.array(z.string().trim().min(1).max(200)).max(32).optional(),
    rejectedAlternatives: z.array(z.string().trim().min(1).max(500)).max(32).optional().describe("High-impact options you considered and why not."),
    parentCandidateId: idSchema.optional(),
  })
  .strict();

export type EngineBuildInput = z.infer<typeof EngineBuildInputSchema>;
export const EngineBuildInputJsonSchema = lazyToolJsonSchema(EngineBuildInputSchema);

export const EngineBuildOutputSchema = z
  .object({
    status: z.enum(["success", "unavailable", "failed"]),
    action: z.string(),
    text: z.string(),
    error: z.string().optional(),
  })
  .strict();

export type EngineBuildOutput = z.infer<typeof EngineBuildOutputSchema>;
export const EngineBuildOutputJsonSchema = lazyToolJsonSchema(EngineBuildOutputSchema);
