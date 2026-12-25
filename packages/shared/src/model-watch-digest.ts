// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The dated open coding model watch (ledger row 2302; specs/model-watch-digest-row-2302.md). An intake
// of facts gathered for one day becomes a digest: every model and runtime release with its licence,
// size, published benchmarks and the shared fits-this-Mac verdict. Pure: callers read the intake, this
// Mac's facts and write the files. No network, no telemetry.

import { z } from "zod";
import { estimateLargeModelFit, type LargeModelFitEstimate } from "./large-model-fit.js";
import { ORVLET_ENGINE_OVERHEAD_BYTES } from "./local-model-fit.js";

export const MODEL_WATCH_DIGEST_SCHEMA = "orvlet.model-watch-digest/1";
export const MODEL_WATCH_INTAKE_SCHEMA = "orvlet.model-watch-intake/1";

const GIB = 1024 ** 3;
const isoDate = /^\d{4}-\d{2}-\d{2}$/u;
const finite = z.number().finite();

export const modelWatchLicenceSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(120),
    category: z.enum(["permissive", "copyleft", "restrictive", "unknown"]),
    summary: z.string().min(1).max(600),
    link: z.string().url().max(2048).optional(),
  })
  .strict();
export type ModelWatchLicence = z.infer<typeof modelWatchLicenceSchema>;

export const modelWatchBenchmarkSchema = z
  .object({
    name: z.string().min(1).max(120),
    score: finite,
    unit: z.string().min(1).max(40),
    source: z.string().min(1).max(400),
    measuredOn: z.string().min(1).max(120).optional(),
  })
  .strict();
export type ModelWatchBenchmark = z.infer<typeof modelWatchBenchmarkSchema>;

export const modelWatchSpeedSchema = z
  .object({
    tokensPerSecond: finite.positive(),
    machine: z.string().min(1).max(120),
    note: z.string().min(1).max(400),
  })
  .strict();
export type ModelWatchSpeed = z.infer<typeof modelWatchSpeedSchema>;

export const modelWatchEntrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
    kind: z.enum(["model", "runtime"]),
    name: z.string().min(1).max(160),
    vendor: z.string().min(1).max(120),
    releasedOn: z.string().regex(isoDate).optional(),
    observedOn: z.string().regex(isoDate),
    summary: z.string().min(1).max(600),
    source: z.string().min(1).max(600),
    repository: z.string().min(1).max(2048).optional(),
    licence: modelWatchLicenceSchema,
    parameters: z.object({ total: finite.positive(), active: finite.positive() }).strict().optional(),
    format: z.string().min(1).max(40).optional(),
    quantization: z.string().min(1).max(40).optional(),
    sizeBytes: z.number().int().positive().optional(),
    sizeKind: z.enum(["reported", "installed", "download"]).optional(),
    residentBytes: z.number().int().positive().optional(),
    routedExpertBytes: z.number().int().positive().optional(),
    pagedResidentBytes: z.number().int().positive().optional(),
    expertPaging: z.literal("jangh").optional(),
    benchmarks: z.array(modelWatchBenchmarkSchema).max(40),
    speed: modelWatchSpeedSchema.optional(),
  })
  .strict();
export type ModelWatchEntry = z.infer<typeof modelWatchEntrySchema>;

/** This Mac's facts the verdict needs, read locally and recorded with the day's intake. */
export const modelWatchMachineSchema = z
  .object({
    model: z.string().min(1).max(80),
    chip: z.string().min(1).max(160),
    memoryBytes: z.number().int().positive(),
    freeDiskBytes: z.number().int().positive(),
    readAt: z.string().datetime({ offset: true }),
    note: z.string().min(1).max(800).optional(),
  })
  .strict();
export type ModelWatchMachine = z.infer<typeof modelWatchMachineSchema>;

export const modelWatchIntakeSchema = z
  .object({
    schema: z.literal(MODEL_WATCH_INTAKE_SCHEMA),
    date: z.string().regex(isoDate),
    recordedAt: z.string().datetime({ offset: true }),
    source: z.string().min(1).max(2000),
    machine: modelWatchMachineSchema,
    entries: z.array(modelWatchEntrySchema).min(1).max(200),
  })
  .strict();
export type ModelWatchIntake = z.infer<typeof modelWatchIntakeSchema>;

export interface ModelWatchDigestEntry extends ModelWatchEntry {
  readonly fit: LargeModelFitEstimate;
}

export interface ModelWatchDigest {
  readonly schema: typeof MODEL_WATCH_DIGEST_SCHEMA;
  readonly date: string;
  readonly recordedAt: string;
  readonly source: string;
  readonly machine: ModelWatchMachine;
  readonly counts: { readonly models: number; readonly runtimes: number };
  readonly entries: readonly ModelWatchDigestEntry[];
  readonly notes: readonly string[];
}

const NOTES = [
  "Recorded locally from the intake; the digest is written to disk and makes no request, and it carries no account or telemetry.",
  "Sizes marked reported are the publisher's or the owner's watch's figures, not file listings on this Mac; installed sizes were measured on this Mac.",
  "The verdict is the shared pre-download estimate (row 2301): fully in memory, only with SSD expert paging, not at all, or unknown. It is not a load or a speed measurement.",
];

function releasedOrder(entry: ModelWatchEntry): string {
  return entry.releasedOn ?? "";
}

/** The digest for one day: validated intake entries ordered deterministically, each with its verdict. */
export function buildModelWatchDigest(intake: unknown): ModelWatchDigest {
  const parsed = modelWatchIntakeSchema.parse(intake);
  const machine = parsed.machine;
  const entries = parsed.entries
    .map((entry) => ({ ...entry, fit: entryFit(entry, machine) }))
    .sort(
      (left, right) =>
        (left.kind === right.kind ? 0 : left.kind === "model" ? -1 : 1) ||
        releasedOrder(right).localeCompare(releasedOrder(left)) ||
        left.name.localeCompare(right.name),
    );
  return {
    schema: MODEL_WATCH_DIGEST_SCHEMA,
    date: parsed.date,
    recordedAt: parsed.recordedAt,
    source: parsed.source,
    machine,
    counts: {
      models: entries.filter((entry) => entry.kind === "model").length,
      runtimes: entries.filter((entry) => entry.kind === "runtime").length,
    },
    entries,
    notes: NOTES,
  };
}

function entryFit(entry: ModelWatchEntry, machine: ModelWatchMachine): LargeModelFitEstimate {
  if (entry.sizeBytes === undefined) {
    return estimateLargeModelFit({ totalMemoryBytes: machine.memoryBytes, freeDiskBytes: machine.freeDiskBytes });
  }
  const resident = entry.residentBytes ?? entry.sizeBytes + ORVLET_ENGINE_OVERHEAD_BYTES;
  return estimateLargeModelFit({
    totalBytes: entry.sizeBytes,
    residentBytes: resident,
    ...(entry.routedExpertBytes !== undefined ? { routedExpertBytes: entry.routedExpertBytes } : {}),
    ...(entry.pagedResidentBytes !== undefined ? { pagedResidentBytes: entry.pagedResidentBytes } : {}),
    ...(entry.expertPaging !== undefined ? { expertPaging: entry.expertPaging } : {}),
    totalMemoryBytes: machine.memoryBytes,
    freeDiskBytes: machine.freeDiskBytes,
    reported: entry.sizeKind === "reported",
    residentIncludesKv: false,
  });
}

function gib(bytes: number): string {
  return `${(bytes / GIB).toFixed(bytes >= 10 * GIB ? 0 : 1)} GB`;
}

/** A file size a person reads: MB under a gigabyte, otherwise GB. */
function sizeText(bytes: number): string {
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < GIB) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return gib(bytes);
}

function cell(value: string): string {
  return value.replace(/\|/gu, "\\|").replace(/\n/gu, " ");
}

function benchmarkLine(entry: ModelWatchEntry): string {
  if (entry.benchmarks.length === 0) return "No published benchmark was stated in the source";
  return entry.benchmarks
    .map((benchmark) => `${benchmark.name} ${benchmark.score} ${benchmark.unit} (${benchmark.source})`)
    .join("; ");
}

function sizeLine(entry: ModelWatchEntry): string {
  if (entry.sizeBytes === undefined) return "Size not stated in the source.";
  const kind = entry.sizeKind === "installed" ? "installed on this Mac" : entry.sizeKind === "download" ? "download" : "reported";
  return `${sizeText(entry.sizeBytes)} (${kind})`;
}

/** The digest as Markdown: a summary table, then one section per entry with its verdict and reasons. */
export function renderModelWatchDigestMarkdown(digest: ModelWatchDigest): string {
  const lines: string[] = [
    `# Open coding model watch — ${digest.date}`,
    "",
    `Source: ${digest.source}`,
    "",
    `This Mac: ${digest.machine.model} · ${digest.machine.chip} · ${gib(digest.machine.memoryBytes)} memory · ${gib(digest.machine.freeDiskBytes)} free disk (read ${digest.machine.readAt}).`,
    ...(digest.machine.note ? ["", digest.machine.note] : []),
    "",
    `Recorded ${digest.recordedAt}. ${digest.counts.models} model(s), ${digest.counts.runtimes} runtime release(s).`,
    "",
    "| Entry | Kind | Released | Licence | Size | Verdict |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const entry of digest.entries) {
    lines.push(
      `| ${cell(entry.name)} | ${entry.kind} | ${entry.releasedOn ?? "not stated"} | ${cell(entry.licence.name)} | ${cell(sizeLine(entry))} | ${cell(verdictLabel(entry.fit.verdict))} |`,
    );
  }
  for (const entry of digest.entries) {
    lines.push(
      "",
      `## ${entry.name} (${entry.kind})`,
      "",
      entry.summary,
      "",
      `- Licence: ${entry.licence.name} (${entry.licence.category}). ${entry.licence.summary}`,
      `- Size: ${sizeLine(entry)}.`,
      `- Benchmarks: ${benchmarkLine(entry)}.`,
      `- Speed: ${entry.speed ? `${entry.speed.tokensPerSecond} tokens/s on ${entry.speed.machine} — ${entry.speed.note}` : "not stated in the source."}`,
      `- Fits this Mac: ${entry.fit.explanation}`,
      ...entry.fit.reasons.map((reason) => `  - ${reason}`),
      `- Source: ${entry.source}`,
    );
  }
  lines.push("", "## Notes", "", ...digest.notes.map((note) => `- ${note}`), "");
  return `${lines.join("\n")}\n`;
}

function verdictLabel(verdict: LargeModelFitEstimate["verdict"]): string {
  if (verdict === "in-memory") return "Fits in memory";
  if (verdict === "ssd-paging") return "Only with SSD expert paging";
  if (verdict === "cannot-run") return "Cannot run on this Mac";
  return "Unknown";
}
