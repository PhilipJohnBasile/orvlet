// Memory consolidation plan (specs/agent-memory.md, "Consolidation"). Pure: decides merges of
// near-duplicate memories, archiving of decayed episodic memories and reports conflicting
// guidance. The store applies a plan; nothing here reads or writes files.

import type { MemoryRecord } from "./record.js";
import { isExpirable } from "./value.js";
import { memoryStrength, tokenJaccard, tokenizeMemoryText, type MemoryUsage } from "./ranking.js";

const MERGE_SIMILARITY = 0.8;
const CONFLICT_DESCRIPTION_SIMILARITY = 0.6;
const DECAYED_STRENGTH = 0.05;
const DECAY_IDLE_DAYS = 90;
const DAY_MS = 86_400_000;

export interface MemoryMergeGroup {
  keep: string;
  merge: string[];
}

export interface MemoryConflict {
  names: [string, string];
  /** The more recently changed of the two (specs/memory-review-corrections.md, "Contradictions"). */
  newer: string;
  reason: string;
}

/** Memory types whose notes can contradict each other: who the user is, how to work, decisions. */
const CONTRADICTION_TYPES = new Set(["user", "feedback", "decision"]);

export interface MemoryConsolidationPlan {
  merges: MemoryMergeGroup[];
  decayed: string[];
  /** Low-value semantic notes (value.ts) to archive. */
  expired: string[];
  conflicts: MemoryConflict[];
}

function normalizedBody(record: MemoryRecord): string {
  return record.body.replace(/\s+/gu, " ").trim().toLowerCase();
}

function mergeable(record: MemoryRecord): boolean {
  return record.layer === "semantic" || record.layer === "episodic";
}

/** Two notes about different dates (two trips) are never merged, however alike their text. */
function sameEvent(left: MemoryRecord, right: MemoryRecord): boolean {
  return (left.event?.start ?? "") === (right.event?.start ?? "") && (left.event?.end ?? "") === (right.event?.end ?? "");
}

export function planMemoryConsolidation(input: {
  records: readonly MemoryRecord[];
  usage: Readonly<Record<string, MemoryUsage>>;
  nowMs: number;
  /** Names the value index ranked as forgettable; undefined keeps the full scan (no index). */
  expiryCandidates?: ReadonlySet<string>;
}): MemoryConsolidationPlan {
  const records = [...input.records].sort((left, right) => left.name.localeCompare(right.name, "en"));
  const tokens = new Map(records.map((record) => [record.name, tokenizeMemoryText(record.body)]));
  const merged = new Set<string>();
  const merges: MemoryMergeGroup[] = [];

  for (const record of records) {
    if (merged.has(record.name) || !mergeable(record)) continue;
    const group = [record];
    for (const other of records) {
      if (other.name === record.name || merged.has(other.name) || !mergeable(other)) continue;
      if (other.type !== record.type || other.layer !== record.layer || !sameEvent(record, other)) continue;
      const identical = normalizedBody(other) === normalizedBody(record) && normalizedBody(record).length > 0;
      const similar = tokenJaccard(tokens.get(record.name)!, tokens.get(other.name)!) >= MERGE_SIMILARITY;
      if (identical || similar) group.push(other);
    }
    if (group.length < 2) continue;
    group.sort(
      (left, right) =>
        right.salience - left.salience ||
        right.updatedAtMs - left.updatedAtMs ||
        left.name.localeCompare(right.name, "en"),
    );
    const [keep, ...rest] = group;
    for (const member of group) merged.add(member.name);
    merges.push({ keep: keep!.name, merge: rest.map((member) => member.name) });
  }

  const decayed: string[] = [];
  for (const record of records) {
    if (record.layer !== "episodic" || merged.has(record.name)) continue;
    const usage = input.usage[record.name];
    const idleSince = Math.max(record.updatedAtMs, usage?.lastRecalledAt ?? 0);
    const idleDays = (input.nowMs - idleSince) / DAY_MS;
    if (idleDays < DECAY_IDLE_DAYS) continue;
    if (memoryStrength(record, usage, input.nowMs) < DECAYED_STRENGTH) decayed.push(record.name);
  }

  const expired = records
    .filter(
      (record) =>
        !merged.has(record.name) &&
        (!input.expiryCandidates || input.expiryCandidates.has(record.name)) &&
        isExpirable(record, input.usage[record.name], input.nowMs),
    )
    .map((record) => record.name);

  return { merges, decayed, expired, conflicts: findMemoryContradictions(records) };
}

/**
 * Possible contradictions: two `user`, `feedback` or `decision` memories of one type whose
 * descriptions share most words but whose texts differ. Reported with the newer one; never changed.
 */
export function findMemoryContradictions(input: readonly MemoryRecord[]): MemoryConflict[] {
  const records = [...input].sort((left, right) => left.name.localeCompare(right.name, "en"));
  const conflicts: MemoryConflict[] = [];
  const guidance = records.filter((record) => record.type !== undefined && CONTRADICTION_TYPES.has(record.type));
  for (let leftIndex = 0; leftIndex < guidance.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < guidance.length; rightIndex += 1) {
      const left = guidance[leftIndex]!;
      const right = guidance[rightIndex]!;
      if (left.type !== right.type || !sameEvent(left, right)) continue;
      const leftWords = tokenizeMemoryText(left.description);
      const rightWords = tokenizeMemoryText(right.description);
      if (leftWords.length === 0 || rightWords.length === 0) continue;
      if (tokenJaccard(leftWords, rightWords) < CONFLICT_DESCRIPTION_SIMILARITY) continue;
      if (normalizedBody(left) === normalizedBody(right)) continue;
      const newer =
        right.updatedAtMs > left.updatedAtMs || (right.updatedAtMs === left.updatedAtMs && right.name > left.name) ? right : left;
      conflicts.push({
        names: [left.name, right.name],
        newer: newer.name,
        reason: `Both describe "${left.description}" but say different things; ${newer.name} is newer. Keep one or reconcile them.`,
      });
    }
  }
  return conflicts;
}

const MERGED_SECTION_HEADER = /^Merged from ([A-Za-z0-9][A-Za-z0-9_-]{0,127}) \((\d{4}-\d{2}-\d{2})\):$/u;

/**
 * Removes the `Merged from <name> (<date>):` sections whose source `drop` selects (a deleted
 * memory, a hidden source). A section runs from its header line to the next header line or blank
 * line, so a section nested by a later merge (inside another source's section) is removed too.
 */
export function stripMergedSections(body: string, drop: (name: string) => boolean): string {
  const lines = body.split("\n");
  const kept: string[] = [];
  let dropping = false;
  let changed = false;
  for (const line of lines) {
    if (line.trim() === "") {
      dropping = false;
      kept.push(line);
      continue;
    }
    const header = MERGED_SECTION_HEADER.exec(line.trim());
    if (header) dropping = drop(header[1]!);
    if (dropping) {
      changed = true;
      continue;
    }
    kept.push(line);
  }
  return changed ? kept.join("\n").replace(/\n{3,}/gu, "\n\n").trim() : body;
}

/** Names of the merged sections in a body, nested ones included. */
export function mergedSectionNames(body: string): string[] {
  const names: string[] = [];
  for (const line of body.split("\n")) {
    const header = MERGED_SECTION_HEADER.exec(line.trim());
    if (header) names.push(header[1]!);
  }
  return names;
}

/** Body of the kept memory after a merge: its own lines, then each other memory's new lines. */
export function mergeMemoryBodies(keep: MemoryRecord, others: readonly MemoryRecord[]): string {
  const seen = new Set(
    keep.body
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const sections = [keep.body.trim()];
  for (const other of others) {
    const newLines = other.body
      .split("\n")
      .filter((line) => line.trim().length > 0 && !seen.has(line.trim()));
    for (const line of newLines) seen.add(line.trim());
    if (newLines.length === 0) continue;
    const date = new Date(other.updatedAtMs).toISOString().slice(0, 10);
    sections.push(`Merged from ${other.name} (${date}):\n${newLines.join("\n")}`);
  }
  return sections.join("\n\n");
}

export function isEmptyConsolidationPlan(plan: MemoryConsolidationPlan): boolean {
  return plan.merges.length === 0 && plan.decayed.length === 0 && plan.expired.length === 0;
}
