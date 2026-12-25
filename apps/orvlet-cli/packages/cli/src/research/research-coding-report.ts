// The report side of `orvlet research code` (specs/qualitative-research-coding.md, "Report and
// rerun"): the summary, the identity comparison that guards --rerun, and the per-item agreement
// with an earlier report.
import { readFile } from "node:fs/promises";
import {
  canonicalJson,
  researchCodingEntrySchema,
  type CodingFailureReason,
  type ResearchCodingEntry,
  type ResearchCodingIdentity,
} from "@orvlet/shared/research-coding";
import { ResearchRefusal, errorMessage, isRecord } from "./research-coding-inputs.js";

export interface CodingSummary {
  items: number;
  coded: number;
  failed: Partial<Record<CodingFailureReason, number>>;
  uncertain: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number | null;
}

export function summarize(items: readonly ResearchCodingEntry[]): CodingSummary {
  const failed: Partial<Record<CodingFailureReason, number>> = {};
  let coded = 0;
  let uncertain = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let priced = false;
  for (const entry of items) {
    if (entry.status === "coded") {
      coded += 1;
      if (entry.uncertain) uncertain += 1;
    } else if (entry.failure) {
      failed[entry.failure.reason] = (failed[entry.failure.reason] ?? 0) + 1;
    }
    if (entry.usage) {
      promptTokens += entry.usage.promptTokens;
      completionTokens += entry.usage.completionTokens;
      totalTokens += entry.usage.totalTokens;
    }
    if (entry.costUsd !== null) {
      costUsd += entry.costUsd;
      priced = true;
    }
  }
  return { items: items.length, coded, failed, uncertain, promptTokens, completionTokens, totalTokens, costUsd: priced ? costUsd : null };
}

/** Every identity field that differs from the earlier report (apart from `createdAt`). */
export function identityDifferences(earlier: unknown, current: ResearchCodingIdentity): string[] {
  if (!isRecord(earlier)) return ["the earlier report has no identity"];
  const differences: string[] = [];
  for (const key of [
    "projectSha256",
    "corpusSha256",
    "rubricSha256",
    "labelsSha256",
    "license",
    "images",
    "temperature",
    "outputContractSha256",
    "cliVersion",
    "model",
  ] as const) {
    if (canonicalJson(earlier[key]) !== canonicalJson(current[key])) {
      differences.push(`${key}: ${JSON.stringify(earlier[key])} → ${JSON.stringify(current[key])}`);
    }
  }
  return differences;
}

export interface EarlierReport {
  path: string;
  items: Map<string, ResearchCodingEntry>;
}

/** Reads the --rerun report and refuses when it is not the same instrument on the same inputs. */
export async function loadEarlierReport(path: string, identity: ResearchCodingIdentity): Promise<EarlierReport> {
  let earlierJson: unknown;
  try {
    earlierJson = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new ResearchRefusal(`The earlier report ${path} could not be read: ${errorMessage(error)}`);
  }
  const differences = identityDifferences((earlierJson as { identity?: unknown })?.identity, identity);
  if (differences.length > 0) {
    throw new ResearchRefusal(`This run is not the same as ${path}:\n${differences.join("\n")}`);
  }
  const items = new Map<string, ResearchCodingEntry>();
  for (const entry of ((earlierJson as { items?: unknown })?.items ?? []) as unknown[]) {
    const { source: _ignored, ...rest } = (entry ?? {}) as Record<string, unknown>;
    const parsed = researchCodingEntrySchema.safeParse(rest);
    if (parsed.success) items.set(parsed.data.id, parsed.data);
  }
  return { path, items };
}

export interface RerunComparison {
  matched: number;
  total: number;
  items: { id: string; matched: boolean }[];
}

/** Per item, whether every coded value equals the earlier report's (failures match failures). */
export function compareRerun(
  earlier: Map<string, ResearchCodingEntry>,
  items: readonly ResearchCodingEntry[],
): RerunComparison {
  const results = items.map((entry) => {
    const before = earlier.get(entry.id);
    if (!before || before.status !== entry.status) return { id: entry.id, matched: false };
    if (before.status === "failed") return { id: entry.id, matched: true };
    const beforeCodes = before.codes ?? {};
    const codes = entry.codes ?? {};
    const ids = new Set([...Object.keys(beforeCodes), ...Object.keys(codes)]);
    for (const id of ids) {
      if ((beforeCodes[id]?.value ?? null) !== (codes[id]?.value ?? null)) return { id: entry.id, matched: false };
    }
    return { id: entry.id, matched: true };
  });
  return { matched: results.filter((entry) => entry.matched).length, total: results.length, items: results };
}

export function formatRate(rate: number | null): string {
  return rate === null ? "n/a" : rate.toFixed(2);
}
