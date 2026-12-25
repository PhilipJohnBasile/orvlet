import { z } from "zod";
import { DifficultyBandReportSchema } from "./difficultyBandingRow2798.js";
import { CompositeVerifierReportSchema, VerifierAuditReportSchema, type GoldSample } from "./verifierAuditRows2796-2797.js";

/**
 * Verifier lab surface (rows 2796, 2797, 2798; specs/verifier-lab-surface.md). One Train op, `verifierLab`, reaches the gold-set
 * audit, the composite verifier and difficulty banding. A verifier is a command: it reads one JSON sample on stdin and exits 0 for
 * pass. The libraries stay pure; Main runs the commands. These schemas bound what crosses the wire.
 */
const absolutePath = z.string().min(1).max(4096).startsWith("/");
/** Argument vector, never a shell string: the first entry is the program. */
export const verifierCommandSchema = z.array(z.string().min(1).max(4096)).min(1).max(16);
export type VerifierCommand = z.infer<typeof verifierCommandSchema>;
const rate = z.number().finite().min(0).max(1);

export const verifierLabRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("audit"),
    name: z.string().trim().min(1).max(80).optional(),
    command: verifierCommandSchema,
    goldPath: absolutePath,
    maxFalsePositiveRate: rate,
  }),
  z.strictObject({
    action: z.literal("composite"),
    checks: z.array(z.strictObject({ name: z.string().trim().min(1).max(80), command: verifierCommandSchema })).min(2).max(5),
    goldPath: absolutePath,
    maxFalsePositiveRate: rate,
    maxFalseNegativeRate: rate.optional(),
    seed: z.number().int().min(0).max(2_147_483_647).optional(),
  }),
  z.strictObject({
    action: z.literal("band"),
    /** The id of a stored audit of the verifier; an unusable, missing or stale audit refuses the run. */
    auditId: z.string().regex(/^[0-9a-f]{12}$/u),
    datasetPath: absolutePath,
    model: z.string().min(1).max(2048),
    k: z.number().int().min(1).max(32),
    easyMin: rate,
    hardMax: rate,
    maxTokens: z.number().int().min(1).max(1024).optional(),
    temperature: z.number().finite().min(0).max(2).optional(),
    seed: z.number().int().min(0).max(2_147_483_647).optional(),
  }),
  z.strictObject({ action: z.literal("list") }),
]);

export const verifierLabRequestWrapperSchema = z.strictObject({ op: z.literal("verifierLab"), request: verifierLabRequestSchema });
export type VerifierLabRequest = z.infer<typeof verifierLabRequestSchema>;
export type VerifierLabRequestWrapper = z.infer<typeof verifierLabRequestWrapperSchema>;

export const storedAuditSchema = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{12}$/u),
  command: verifierCommandSchema,
  goldPath: z.string().max(4096),
  createdAt: z.string().max(40),
  /** Hash of the command text, the files it names and the gold set; any change makes the audit stale. */
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  report: VerifierAuditReportSchema,
});
export type StoredAudit = z.infer<typeof storedAuditSchema>;

export const bandedDatasetSchema = z.strictObject({
  path: z.string().max(4096),
  sourcePath: z.string().max(4096),
  createdAt: z.string().max(40),
  sourceRows: z.number().int().min(0),
  hardRows: z.number().int().min(0),
});
export type BandedDataset = z.infer<typeof bandedDatasetSchema>;

export const verifierLabResultSchema = z.strictObject({
  /** True when the verifier subprocesses ran with outbound network denied by the operating system. */
  networkDenied: z.boolean(),
  audit: storedAuditSchema.optional(),
  composite: CompositeVerifierReportSchema.optional(),
  band: z.strictObject({ report: DifficultyBandReportSchema, outputPath: z.string().max(4096), sourceRows: z.number().int().min(0), hardRows: z.number().int().min(0) }).optional(),
  audits: z.array(storedAuditSchema).max(200).optional(),
  bandedDatasets: z.array(bandedDatasetSchema).max(200).optional(),
});
export type VerifierLabResult = z.infer<typeof verifierLabResultSchema>;

export const verifierLabRequestSchemas = [verifierLabRequestWrapperSchema] as const;

/** `python3 /path/check.py --strict "two words"` -> argv. Quotes group words; there is no shell, no expansion, no escapes. */
export function splitCommandLine(text: string): string[] {
  const out: string[] = [];
  let current = "", quote: string | null = null, started = false;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/u.test(char)) {
      if (started || current) out.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote) throw new Error("The command has an unclosed quote.");
  if (started || current) out.push(current);
  return out;
}

/** POSIX single-quote join, used only to hand the argv to the banding scorer, which splits it again without a shell. */
export const quoteCommandLine = (argv: readonly string[]): string => argv.map((arg) => (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(" ");

const goldLineSchema = z.strictObject({ id: z.string().min(1).max(200).optional(), sample: z.unknown(), label: z.enum(["good", "bad"]) });

/** Gold JSONL: one `{"sample": ..., "label": "good"|"bad"}` per line. Throws a message naming the line. */
export function parseGoldJsonl(text: string): GoldSample<unknown>[] {
  const out: GoldSample<unknown>[] = [];
  const lines = text.split("\n");
  lines.forEach((raw, index) => {
    if (!raw.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(`Gold set line ${index + 1} is not JSON.`);
    }
    const parsed = goldLineSchema.safeParse(value);
    if (!parsed.success || parsed.data.sample === undefined) throw new Error(`Gold set line ${index + 1} needs "sample" and a "label" of good or bad.`);
    out.push({ id: parsed.data.id ?? `gold-${out.length + 1}`, sample: parsed.data.sample, label: parsed.data.label });
  });
  if (out.length === 0) throw new Error("The gold set is empty.");
  return out;
}

export interface BandSourceRow { id: string; raw: string; prompt: string; expected?: unknown }

/** Dataset JSONL for banding: each row needs a string `prompt`; `id` defaults to row-N. Raw lines are kept verbatim. */
export function parseBandRows(text: string): BandSourceRow[] {
  const rows: BandSourceRow[] = [];
  const seen = new Set<string>();
  text.split("\n").forEach((raw, index) => {
    if (!raw.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(`Dataset line ${index + 1} is not JSON.`);
    }
    const row = value as { id?: unknown; prompt?: unknown; expected?: unknown };
    if (typeof row !== "object" || row === null || typeof row.prompt !== "string" || !row.prompt) throw new Error(`Dataset line ${index + 1} needs a "prompt" text.`);
    const id = typeof row.id === "string" && row.id ? row.id : `row-${index + 1}`;
    if (seen.has(id)) throw new Error(`Dataset has the id ${id} twice.`);
    seen.add(id);
    rows.push({ id, raw, prompt: row.prompt, ...(row.expected !== undefined ? { expected: row.expected } : {}) });
  });
  if (rows.length === 0) throw new Error("The dataset is empty.");
  return rows;
}

declare module "./protocol.js" {
  interface TrainingResult {
    /** Rows 2796, 2797, 2798: a verifier lab result. */
    readonly verifierLab?: VerifierLabResult;
  }
}
