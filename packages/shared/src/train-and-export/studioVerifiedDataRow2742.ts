import { z } from "zod";
import { overlapReward } from "./studioAsyncRlRow2821.js";

/**
 * Verifier-gated rejection-sampling data (row 2742, specs/model-studio-verified-data-row2742.md): sample several answers per
 * brief from a local chat model, keep only answers that pass a hard gate, take the best-scoring survivor as the SFT target,
 * and mix in grounding pairs (a gold fact with two distractors). Pure: schemas, the gate and the grounding rows.
 */
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/u);
const pattern = z.string().min(1).max(120).refine((value) => { try { new RegExp(value, "iu"); return true; } catch { return false; } }, "The pattern is not a valid regular expression.");

export const verifiedDataRequestSchemas = [
  z.strictObject({
    op: z.literal("buildVerifiedData"),
    /** A chat model in the local Engine that writes the candidates. */
    model: z.string().min(1).max(2048),
    /** JSONL rows `{brief, reference?}`; a reference makes the score its word overlap with the answer. */
    briefsPath: z.string().min(1).max(4096).startsWith("/"),
    /** Optional JSONL rows `{question, gold}` for grounding pairs. */
    groundingPath: z.string().min(1).max(4096).startsWith("/").optional(),
    name,
    samples: z.number().int().min(2).max(8).default(4),
    temperature: z.number().min(0.1).max(1.5).default(0.9),
    maxTokens: z.number().int().min(8).max(256).default(64),
    gate: z.strictObject({ mustMatch: pattern.optional(), forbid: pattern.optional(), maxWords: z.number().int().min(1).max(400).optional() }).default({}),
  }),
  z.strictObject({ op: z.literal("listVerifiedData") }),
] as const;
export type BuildVerifiedDataRequest = z.infer<(typeof verifiedDataRequestSchemas)[0]>;
export type VerifiedGate = BuildVerifiedDataRequest["gate"];

export const verifiedDataRecordSchema = z.object({
  id: z.string().uuid(),
  at: z.number(),
  name,
  model: z.string().max(2048),
  briefs: z.number().int().nonnegative(),
  samples: z.number().int().positive(),
  candidates: z.number().int().nonnegative(),
  passing: z.number().int().nonnegative(),
  kept: z.number().int().nonnegative(),
  groundingPairs: z.number().int().nonnegative(),
  dropped: z.array(z.object({ brief: z.string().max(300), reason: z.string().max(200) })).max(200),
  /** Folder holding train.jsonl (SFT + grounding rows, ready for New fine-tune), sft.jsonl, grounding.jsonl and report.json. */
  directory: z.string().max(4096),
});
export type VerifiedDataRecord = z.infer<typeof verifiedDataRecordSchema>;

/** The hard gate: every condition must hold. Returns the reason it failed, if any. */
export function gateProblem(output: string, gate: VerifiedGate): string | undefined {
  const text = output.trim();
  if (!text) return "empty answer";
  if (gate.maxWords !== undefined && text.split(/\s+/u).length > gate.maxWords) return `longer than ${gate.maxWords} words`;
  if (gate.mustMatch && !new RegExp(gate.mustMatch, "iu").test(text)) return `does not match /${gate.mustMatch}/`;
  if (gate.forbid && new RegExp(gate.forbid, "iu").test(text)) return `matches forbidden /${gate.forbid}/`;
  return undefined;
}

export function verifyCandidate(output: string, reference: string | undefined, gate: VerifiedGate): { score: number; passesGate: boolean } {
  const passesGate = gateProblem(output, gate) === undefined;
  return { passesGate, score: passesGate ? (reference ? overlapReward(output, reference) : 1) : 0 };
}

/** A grounding pair as a chat row: the model must pick the option the record supports. Option order is fixed by the pair index. */
export function groundingChatRow(pair: { question: string; gold: string; distractors: readonly [string, string] }, index: number): { messages: { role: "user" | "assistant"; content: string }[] } {
  const options = [pair.gold, ...pair.distractors];
  const rotate = index % 3;
  const ordered = [...options.slice(rotate), ...options.slice(0, rotate)];
  return {
    messages: [
      { role: "user", content: `${pair.question}\nOptions:\n${ordered.map((option, i) => `${String.fromCharCode(65 + i)}. ${option}`).join("\n")}\nAnswer with the option the record supports.` },
      { role: "assistant", content: pair.gold },
    ],
  };
}
