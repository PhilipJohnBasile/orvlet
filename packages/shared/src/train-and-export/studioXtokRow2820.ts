import { z } from "zod";

/**
 * Cross-tokenizer distillation (row 2820, specs/model-studio-xtok-row2820.md). Pure: the request, the report and the
 * plain-language comparison. The worker aligns teacher and student outputs with universal logit distillation (sorted
 * probability vectors, no shared vocabulary needed) and compares that run with sequence distillation on the same data.
 */
export const xtokRequestSchemas = [
  z.strictObject({
    op: z.literal("distillCrossTokenizer"),
    teacherModel: z.string().min(1).max(2048),
    studentModel: z.string().min(1).max(2048),
    /** JSONL rows with `prompt` and `completion`; the held-out rows must not repeat a training prompt. */
    trainPath: z.string().min(1).max(4096).startsWith("/"),
    heldOutPath: z.string().min(1).max(4096).startsWith("/"),
    iterations: z.number().int().min(10).max(2000).default(150),
  }),
  z.strictObject({ op: z.literal("listXtokReports") }),
] as const;

const arm = z.object({ label: z.string().max(100), referenceNll: z.number(), exactMatch: z.number(), rows: z.number().int(), trainSeconds: z.number().optional(), firstLoss: z.number().optional(), lastLoss: z.number().optional(), iterations: z.number().int().optional() });
export const xtokReportSchema = z.object({
  id: z.string().uuid(),
  at: z.number(),
  teacherModel: z.string().max(2048),
  studentModel: z.string().max(2048),
  teacherTokenizer: z.string().max(64),
  studentTokenizer: z.string().max(64),
  alignment: z.string().max(100),
  trainRows: z.number().int(),
  heldOutRows: z.number().int(),
  teacher: arm,
  arms: z.object({ base: arm, aligned: arm, sequence: arm }),
  adapters: z.object({ aligned: z.string().max(4096), sequence: z.string().max(4096) }),
});
export type XtokReport = z.infer<typeof xtokReportSchema>;

export function describeXtok(report: XtokReport): string[] {
  const { base, aligned, sequence } = report.arms;
  const fmt = (item: { referenceNll: number; exactMatch: number }) => `held-out reference NLL ${item.referenceNll.toFixed(3)}, exact match ${Math.round(item.exactMatch * 100)}%`;
  const winner = aligned.referenceNll < sequence.referenceNll ? "aligned loss" : aligned.referenceNll > sequence.referenceNll ? "sequence distillation" : "neither";
  return [
    `Teacher and student use different tokenizers (${report.teacherTokenizer}… vs ${report.studentTokenizer}…); alignment: ${report.alignment}.`,
    `Untrained student: ${fmt(base)}.`,
    `Aligned-loss run: ${fmt(aligned)}.`,
    `Sequence distillation: ${fmt(sequence)}.`,
    `On ${report.heldOutRows} held-out rows ${winner} gives the lower reference NLL; the teacher itself scores ${fmt(report.teacher)}.`,
  ];
}
