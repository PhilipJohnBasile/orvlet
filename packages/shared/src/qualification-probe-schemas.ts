/**
 * Receipt schemas of the bounded tool and quality probes (rows 1594/1595,
 * specs/predictive-router-and-harness-rows1594-1596.md, "Qualification lanes, tool and quality
 * probes"). A passing probe must carry its evidence; counts and hashes only, never output text.
 */
import { z } from "zod";
import {
  QUALITY_PROBE_CLASSES,
  QUALITY_PROBE_SUITE_IDS,
  qualityClassResultSchema,
} from "./qualification-quality-suite.js";

const qualificationProbeStatusSchema = z.enum(["pass", "fail", "not-run"]);
const reasonSchema = z.string().trim().min(1).max(500);

/** Bounded tool probe: one offered function, one request; pass only on a correct call. */
export const toolsProbeSchema = z
  .object({
    status: qualificationProbeStatusSchema,
    /** How the call was observed: structured `tool_calls`, a JSON object, a pythonic call, or Qwen XML tags. */
    format: z.enum(["structured", "json", "pythonic", "xml"]).optional(),
    elapsedMs: z.number().positive().optional(),
    outputTextSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional(),
    reason: reasonSchema.optional(),
  })
  .strict()
  .refine(
    (probe) => probe.status === "pass" || probe.reason !== undefined,
    "A non-passing tool probe names its reason",
  )
  .refine(
    (probe) =>
      probe.status !== "pass" ||
      (probe.format !== undefined && probe.outputTextSha256 !== undefined),
    "A passing tool probe names the observed call format and the output hash",
  );
/** Bounded quality probe over the versioned suite; counts and hashes only, never output text. */
export const qualityProbeSchema = z
  .object({
    status: qualificationProbeStatusSchema,
    suite: z.enum(QUALITY_PROBE_SUITE_IDS).optional(),
    /** How the quality numbers were produced: against a full-precision reference, or as served (row 2367). */
    mode: z.enum(["preserve", "as_quantized"]).optional(),
    /** In preserve mode, the full-precision candidate the retained fraction was measured against. */
    referenceCandidateId: z.string().trim().min(1).max(400).optional(),
    /** In preserve mode, overall fraction / reference fraction, capped at 1. */
    retained: z.number().min(0).max(1).optional(),
    byClass: z.partialRecord(z.enum(QUALITY_PROBE_CLASSES), qualityClassResultSchema).optional(),
    outputSha256: z
      .array(z.string().regex(/^[0-9a-f]{64}$/u))
      .max(64)
      .optional(),
    elapsedMs: z.number().positive().optional(),
    reason: reasonSchema.optional(),
  })
  .strict()
  .refine(
    (probe) => probe.status !== "pass" || (probe.suite !== undefined && probe.byClass !== undefined),
    "A passing quality probe names its suite and per-class results",
  )
  .refine(
    (probe) => probe.mode !== "preserve" || probe.referenceCandidateId !== undefined,
    "A preserve-mode quality probe names the reference candidate it was measured against",
  )
  .refine(
    (probe) => probe.mode !== "as_quantized" || probe.referenceCandidateId === undefined,
    "An as_quantized quality probe takes no reference candidate",
  )
  .refine(
    (probe) => probe.status === "pass" || probe.reason !== undefined,
    "A non-passing quality probe names its reason",
  );
