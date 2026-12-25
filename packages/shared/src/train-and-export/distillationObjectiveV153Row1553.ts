// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Tokenizer-aligned logit and probability distillation objective (row 1553, see
 * specs/training-and-creation-capabilities.md "Training, transformation and evaluation").
 *
 * Pure: no I/O, no model, no training worker. It validates the teacher/student binding and
 * computes the temperature-scaled, masked KL objective for explicit teacher probability payloads.
 * It refuses incompatible tokenizer alignment and missing teacher probabilities, labels top-k
 * approximations as such, and never reports sequence-only targets as full-vocabulary KL.
 */
import { z } from "zod";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const tokenId = z.number().int().min(0).max(2_000_000);

/** Identity of a tokenizer: the file hash and the number of ids it can emit. */
export const distillationTokenizerSchema = z.strictObject({
  tokenizerSHA256: sha256,
  vocabSize: z.number().int().min(1).max(2_000_000),
});
export type DistillationTokenizer = z.infer<typeof distillationTokenizerSchema>;

/**
 * How teacher token ids map onto student token ids. `identical` requires the same tokenizer hash.
 * `explicit-map` lists, for every teacher id, the student id; it must be a bijection onto the
 * student vocabulary, so no teacher mass is dropped or invented.
 */
export const distillationAlignmentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("identical") }),
  z.strictObject({ kind: z.literal("explicit-map"), teacherToStudent: z.array(tokenId).min(1).max(2_000_000) }),
]);
export type DistillationAlignment = z.infer<typeof distillationAlignmentSchema>;

const finiteLogits = z.array(z.number().finite()).min(1).max(2_000_000);

/** Teacher payload for one position. Absent (null) means the teacher probabilities are missing. */
export const teacherPositionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("full-logits"), logits: finiteLogits }),
  z.strictObject({
    kind: z.literal("topk-logits"),
    k: z.number().int().min(1).max(4096),
    entries: z.array(z.strictObject({ token: tokenId, logit: z.number().finite() })).min(1).max(4096),
  }),
  z.strictObject({ kind: z.literal("sequence-only"), token: tokenId }),
]);
export type TeacherPosition = z.infer<typeof teacherPositionSchema>;

export const distillationPositionSchema = z.strictObject({
  masked: z.boolean(),
  teacher: teacherPositionSchema.nullable(),
  studentLogits: finiteLogits,
});
export type DistillationPosition = z.infer<typeof distillationPositionSchema>;

export const distillationInputSchema = z.strictObject({
  temperature: z.number().finite().gt(0).max(20),
  teacherTokenizer: distillationTokenizerSchema,
  studentTokenizer: distillationTokenizerSchema,
  alignment: distillationAlignmentSchema,
  positions: z.array(distillationPositionSchema).min(1).max(65_536),
});
export type DistillationInput = z.infer<typeof distillationInputSchema>;

/** Labels a caller must report verbatim; the approximation is never presented as full-vocabulary KL. */
export const DISTILLATION_LABELS = {
  full: "full-vocabulary-kl",
  topk: "top-k-approximate-kl",
} as const;

export type DistillationResult =
  | { status: "refused"; reason: string }
  | { status: "sequence-only"; maskedPositions: number; reason: string }
  | {
      status: "measured";
      label: (typeof DISTILLATION_LABELS)[keyof typeof DISTILLATION_LABELS];
      /** Top-k size for the approximation; null for full distributions. */
      k: number | null;
      temperature: number;
      /** T^2-scaled KL averaged over masked positions. */
      loss: number;
      maskedPositions: number;
    };

function refuse(reason: string): DistillationResult {
  return { status: "refused", reason };
}

/** Returns null when the alignment is usable for the two tokenizers, else the refusal reason. */
export function checkDistillationAlignment(
  teacher: DistillationTokenizer,
  student: DistillationTokenizer,
  alignment: DistillationAlignment,
): string | null {
  if (alignment.kind === "identical") {
    if (teacher.tokenizerSHA256 !== student.tokenizerSHA256 || teacher.vocabSize !== student.vocabSize) {
      return "identical alignment requires the same tokenizer hash and vocabulary size";
    }
    return null;
  }
  const map = alignment.teacherToStudent;
  if (map.length !== teacher.vocabSize) {
    return "explicit alignment must list one student id for every teacher id";
  }
  if (student.vocabSize !== teacher.vocabSize) {
    return "explicit alignment must be a bijection; vocabulary sizes differ";
  }
  const seen = new Uint8Array(student.vocabSize);
  for (const id of map) {
    if (id >= student.vocabSize) return "explicit alignment maps outside the student vocabulary";
    if (seen[id] === 1) return "explicit alignment maps two teacher ids to one student id";
    seen[id] = 1;
  }
  return null;
}

function logSoftmax(values: readonly number[], temperature: number): number[] {
  let max = -Infinity;
  for (const v of values) max = Math.max(max, v / temperature);
  let sum = 0;
  for (const v of values) sum += Math.exp(v / temperature - max);
  const lse = max + Math.log(sum);
  return values.map((v) => v / temperature - lse);
}

/** KL(p || q) for two log-probability vectors over the same support. */
function klFromLog(logP: readonly number[], logQ: readonly number[]): number {
  let total = 0;
  for (let i = 0; i < logP.length; i += 1) {
    const p = Math.exp(logP[i] ?? 0);
    total += p * ((logP[i] ?? 0) - (logQ[i] ?? 0));
  }
  return Math.max(0, total);
}

/**
 * Masked, temperature-scaled distillation loss. Each masked position contributes T^2 * KL between
 * the teacher and student distributions at temperature T; unmasked positions are ignored.
 */
export function computeDistillationLoss(raw: unknown): DistillationResult {
  const parsed = distillationInputSchema.safeParse(raw);
  if (!parsed.success) return refuse("invalid distillation input");
  const input = parsed.data;

  const alignmentError = checkDistillationAlignment(input.teacherTokenizer, input.studentTokenizer, input.alignment);
  if (alignmentError !== null) return refuse(alignmentError);

  const masked = input.positions.filter((position) => position.masked);
  if (masked.length === 0) return refuse("no masked positions to distill");

  for (const position of masked) {
    if (position.teacher === null) return refuse("missing teacher probabilities on a masked position");
  }
  const kinds = new Set(masked.map((position) => position.teacher?.kind));
  if (kinds.size > 1) return refuse("mixed teacher payload kinds in one objective");

  const kind = masked[0]?.teacher?.kind;
  if (kind === "sequence-only") {
    return {
      status: "sequence-only",
      maskedPositions: masked.length,
      reason: "sequence-only targets carry no probabilities; no logit KL is computed",
    };
  }

  const studentVocab = input.studentTokenizer.vocabSize;
  const teacherVocab = input.teacherTokenizer.vocabSize;
  const map: readonly number[] | null =
    input.alignment.kind === "explicit-map" ? input.alignment.teacherToStudent : null;
  const toStudent = (teacherToken: number): number => (map === null ? teacherToken : (map[teacherToken] ?? -1));

  let total = 0;
  let k: number | null = null;

  for (const position of masked) {
    const studentLogits = position.studentLogits;
    if (studentLogits.length !== studentVocab) {
      return refuse("student logits do not match the student vocabulary size");
    }
    const teacher = position.teacher;
    if (teacher === null || teacher.kind === "sequence-only") {
      return refuse("teacher payload kind changed mid-objective");
    }

    if (teacher.kind === "full-logits") {
      if (teacher.logits.length !== teacherVocab) {
        return refuse("teacher logits do not match the teacher vocabulary size");
      }
      const alignedTeacher = Array.from({ length: studentVocab }, () => 0);
      for (let t = 0; t < teacherVocab; t += 1) {
        alignedTeacher[toStudent(t)] = teacher.logits[t] ?? 0;
      }
      const logP = logSoftmax(alignedTeacher, input.temperature);
      const logQ = logSoftmax(studentLogits, input.temperature);
      total += input.temperature * input.temperature * klFromLog(logP, logQ);
      continue;
    }

    // Top-k approximation: restrict both distributions to the teacher's kept tokens and renormalize.
    if (k !== null && k !== teacher.k) return refuse("top-k size differs between positions");
    k = teacher.k;
    if (teacher.entries.length !== teacher.k) return refuse("top-k entries do not match the declared k");
    const seen = new Set<number>();
    const teacherLogits: number[] = [];
    const studentSubset: number[] = [];
    for (const entry of teacher.entries) {
      if (entry.token >= teacherVocab) return refuse("top-k token is outside the teacher vocabulary");
      const target = toStudent(entry.token);
      if (target < 0 || target >= studentVocab) return refuse("top-k token has no student alignment");
      if (seen.has(target)) return refuse("top-k entries repeat a token");
      seen.add(target);
      teacherLogits.push(entry.logit);
      studentSubset.push(studentLogits[target] ?? 0);
    }
    const logP = logSoftmax(teacherLogits, input.temperature);
    const logQ = logSoftmax(studentSubset, input.temperature);
    total += input.temperature * input.temperature * klFromLog(logP, logQ);
  }

  const isTopK = kind === "topk-logits";
  return {
    status: "measured",
    label: isTopK ? DISTILLATION_LABELS.topk : DISTILLATION_LABELS.full,
    k: isTopK ? k : null,
    temperature: input.temperature,
    loss: total / masked.length,
    maskedPositions: masked.length,
  };
}
