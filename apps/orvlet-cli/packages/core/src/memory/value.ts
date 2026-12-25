// Measured value of a memory note (specs/agent-memory.md, "Idle-time consolidation by measured
// value"): salience, how often it was recalled and how long it has sat unused. Pure.

import type { MemoryRecord } from "./record.js";
import type { MemoryUsage } from "./ranking.js";

const DAY_MS = 86_400_000;
const VALUE_HALF_LIFE_DAYS = 180;
export const EXPIRE_IDLE_DAYS = 365;
export const EXPIRE_VALUE_BELOW = 0.15;

export function idleDays(record: MemoryRecord, usage: MemoryUsage | undefined, nowMs: number): number {
  const since = Math.max(record.updatedAtMs, usage?.lastRecalledAt ?? 0);
  return Math.max(0, (nowMs - since) / DAY_MS);
}

export function memoryValue(record: MemoryRecord, usage: MemoryUsage | undefined, nowMs: number): number {
  const recalls = usage?.recallCount ?? 0;
  return record.salience * (1 + Math.log(1 + recalls)) * 0.5 ** (idleDays(record, usage, nowMs) / VALUE_HALF_LIFE_DAYS);
}

/** Expirable: a model-written semantic note, never recalled, long idle and of low value. */
export function isExpirable(record: MemoryRecord, usage: MemoryUsage | undefined, nowMs: number): boolean {
  if (record.layer !== "semantic" || record.author !== "model") return false;
  if ((usage?.recallCount ?? 0) > 0) return false;
  return idleDays(record, usage, nowMs) >= EXPIRE_IDLE_DAYS && memoryValue(record, usage, nowMs) < EXPIRE_VALUE_BELOW;
}

const MAX_MERGED_BODY_CHARS = 1500;
const DIGEST_CHARS = 160;
const MERGED_HEADER = /^Merged from [A-Za-z0-9][A-Za-z0-9_-]{0,127} \(\d{4}-\d{2}-\d{2}\):$/u;

/**
 * Shrinks each `Merged from` section to its header and first line when the body is long; the full
 * text of every source is in `archive/`. Returns the body unchanged when it is short enough.
 */
export function summariseMergedBody(body: string): string {
  if (body.length <= MAX_MERGED_BODY_CHARS) return body;
  const out: string[] = [];
  // "header": next line is the section's first line; "dropping": the rest of the section.
  let mode: "text" | "header" | "dropping" = "text";
  for (const line of body.split("\n")) {
    if (MERGED_HEADER.test(line.trim())) {
      out.push(line);
      mode = "header";
    } else if (line.trim() === "") {
      out.push(line);
      mode = "text";
    } else if (mode === "header") {
      out.push(line.length > DIGEST_CHARS ? `${line.slice(0, DIGEST_CHARS - 1)}…` : line);
      mode = "dropping";
    } else if (mode === "text") {
      out.push(line);
    }
  }
  return out.join("\n");
}
