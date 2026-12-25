// Inputs of `orvlet research code` (specs/qualitative-research-coding.md): flags, the project's
// items and held-out labels, the journal, and the classification of request errors. File access
// lives here; the run itself is in research-coding-run.ts.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { detectImageMediaType } from "@orvlet/contracts";
import { OFFLINE_ERROR_CODE, OFFLINE_ERROR_MESSAGE } from "@orvlet/shared/offline-mode";
import {
  researchCodingJournalEntrySchema,
  researchCodingLabelSchema,
  type CodingFailureReason,
  type ResearchCodingEntry,
  type ResearchCodingItem,
  type ResearchCodingLabel,
  type ResearchCodingProject,
} from "@orvlet/shared/research-coding";
import { resolveUserPath, sha256Text } from "../eval-experiment-report.js";

export const RESEARCH_CODING_USAGE = `Usage: orvlet research code <project.json> [--out <report.json>] [--rerun <report.json>] [--retry-failed] [--json] [--cwd <dir>]

Codes every corpus item with one model request per item (specs/qualitative-research-coding.md).
--out writes the report (default <name>-coding.json); the journal <out>.journal.jsonl is reused on
the next run so finished requests are never sent again. --rerun compares with an earlier report and
refuses when the identity changed. --retry-failed sends journaled failures again.
Exit code: 0 when every item is coded, 1 when any item failed or the run was stopped, 2 for a refusal.`;

/** A refusal: nothing was sent and the CLI exits 2. */
export class ResearchRefusal extends Error {}

export interface ResearchCodingCommandInput {
  positionals: readonly string[];
  out?: string;
  rerun?: string;
  retryFailed: boolean;
  json: boolean;
  cwd?: string;
  help?: boolean;
}

export interface LoadedItem {
  item: ResearchCodingItem;
  modality: "text" | "image" | "observation";
  sourceSha256: string;
  mediaType?: string;
  dataUrl?: string;
}

export type EntryBase = Pick<ResearchCodingEntry, "id" | "sourceSha256" | "modality" | "requestKey">;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

/** The offline guard refused the connection (`specs/offline-mode.md`). */
export function isOfflineRefusal(error: unknown): boolean {
  return errorChain(error).some((entry) => {
    if (isRecord(entry) && entry.code === OFFLINE_ERROR_CODE) return true;
    return typeof (entry as Error | undefined)?.message === "string" &&
      (entry as Error).message.includes(OFFLINE_ERROR_MESSAGE);
  });
}

export function isStructuredOutputUnsupported(error: unknown): boolean {
  return errorChain(error).some(
    (entry) => errorMessage(entry) === "Model does not support structured output",
  );
}

export function isImageInputUnsupported(error: unknown): boolean {
  return errorChain(error).some(
    (entry) => errorMessage(entry) === "Model does not support image input",
  );
}

/** A failed entry that spent no reply (nothing to hash, no usage). */
export function failure(reason: CodingFailureReason, detail: string, base: EntryBase): ResearchCodingEntry {
  return {
    ...base,
    replySha256: null,
    codes: null,
    uncertain: false,
    usage: null,
    costUsd: null,
    durationMs: 0,
    status: "failed",
    failure: { reason, detail },
  };
}

/** Only outcomes that already spent the request are journaled (`specs/qualitative-research-coding.md`). */
export function isJournaled(entry: ResearchCodingEntry): boolean {
  return (
    entry.status === "coded" ||
    entry.failure?.reason === "parse" ||
    entry.failure?.reason === "invalid-value"
  );
}

/** Unsupported modalities and missing observations never reach the provider. */
export function isRequestCounted(entry: ResearchCodingEntry): boolean {
  return (
    entry.failure?.reason !== "unsupported-modality" && entry.failure?.reason !== "missing-observation"
  );
}

export async function loadItems(project: ResearchCodingProject, projectDir: string): Promise<LoadedItem[]> {
  const items: LoadedItem[] = [];
  for (const item of project.corpus.items) {
    if (item.text !== undefined) {
      items.push({ item, modality: "text", sourceSha256: sha256Text(item.text) });
      continue;
    }
    const path = resolveUserPath(item.image!, projectDir);
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      throw new ResearchRefusal(`The image of item ${item.id} could not be read: ${path} (${errorMessage(error)})`);
    }
    const mediaType = detectImageMediaType(bytes);
    if (!mediaType) {
      throw new ResearchRefusal(`The image of item ${item.id} is not a PNG, JPEG, GIF or WebP file: ${path}`);
    }
    items.push({
      item,
      modality: project.images === "vision" ? "image" : "observation",
      sourceSha256: sha256Text(bytes.toString("base64")),
      mediaType,
      dataUrl: `data:${mediaType};base64,${bytes.toString("base64")}`,
    });
  }
  return items;
}

/** Held-out labels (JSON lines). They are hashed into the identity and never sent to the model. */
export async function loadLabels(path: string): Promise<{ labels: ResearchCodingLabel[]; sha256: string }> {
  const text = await readFile(path, "utf8").catch((error) => {
    throw new ResearchRefusal(`The labels file ${path} could not be read: ${errorMessage(error)}`);
  });
  const labels: ResearchCodingLabel[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ResearchRefusal(`The labels file ${path} has invalid JSON on line ${index + 1}.`);
    }
    const result = researchCodingLabelSchema.safeParse(parsed);
    if (!result.success) {
      throw new ResearchRefusal(`The labels file ${path} has an invalid label on line ${index + 1}: ${result.error.issues[0]?.message ?? "invalid"}`);
    }
    labels.push(result.data);
  }
  return { labels, sha256: sha256Text(text) };
}

/**
 * Reads the journal next to the report: finished requests of this coding identity are reused as
 * they are; lines of another identity, invalid JSON or an invalid shape are counted and ignored.
 */
export async function readJournal(
  journalPath: string,
  codingIdentitySha256: string,
): Promise<{ entries: Map<string, ResearchCodingEntry>; ignored: number }> {
  const entries = new Map<string, ResearchCodingEntry>();
  let ignored = 0;
  let text = "";
  try {
    text = await readFile(journalPath, "utf8");
  } catch {
    text = "";
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let parsedLine: unknown;
    try {
      parsedLine = JSON.parse(trimmed);
    } catch {
      ignored += 1;
      continue;
    }
    const parsed = researchCodingJournalEntrySchema.safeParse(parsedLine);
    if (!parsed.success || parsed.data.codingIdentitySha256 !== codingIdentitySha256) {
      ignored += 1;
      continue;
    }
    entries.set(parsed.data.requestKey, parsed.data.entry);
  }
  return { entries, ignored };
}

/** Appends one finished request before the next item is sent. */
export async function appendJournal(
  journalPath: string,
  entry: ResearchCodingEntry,
  codingIdentitySha256: string,
): Promise<void> {
  await mkdir(dirname(journalPath), { recursive: true });
  const line = {
    requestKey: entry.requestKey,
    itemId: entry.id,
    codingIdentitySha256,
    entry,
    recordedAt: new Date().toISOString(),
  };
  await appendFile(journalPath, `${JSON.stringify(line)}\n`);
}

/** Parses `orvlet research code` flags; shared with the research dispatcher. */
export function parseResearchCodingArgs(argv: readonly string[]): ResearchCodingCommandInput {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      out: { type: "string" },
      rerun: { type: "string" },
      "retry-failed": { type: "boolean" },
      json: { type: "boolean" },
      cwd: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  return {
    positionals,
    ...(values.out !== undefined ? { out: values.out } : {}),
    ...(values.rerun !== undefined ? { rerun: values.rerun } : {}),
    retryFailed: values["retry-failed"] === true,
    json: values.json === true,
    ...(values.cwd !== undefined ? { cwd: values.cwd } : {}),
    ...(values.help === true ? { help: true as const } : {}),
  };
}
