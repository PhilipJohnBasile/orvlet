// What every derived view of project memory shows (specs/memory-review-corrections.md). Pure: one
// view builder decides which memories are shown or hidden by an exclusion, strips merged sections
// whose source is hidden or deleted, marks possible contradictions and adds time labels. The
// `# Project memory` index, pinned memories, MemoryRecall, automatic recall and Settings review all
// read memories through it, and a running task redacts recalled blocks it no longer shows.

import { createHash } from "node:crypto";

import { findMemoryContradictions, stripMergedSections } from "./consolidation.js";
import { lineHasExcludedPhrase, memoryHiddenBy, type MemoryExclusion } from "./exclusions.js";
import { escapeMemoryAttribute, type formatRecalledMemoryBlock } from "./recall-format.js";
import type { MemoryRecord } from "./record.js";
import { linkedMemoryName } from "./store-guards.js";
import { localDateKey, memoryEventStatus } from "./temporal.js";
import { reviewFeedbackProvenance } from "@orvlet/shared/review-feedback-memory";
import type { ReviewFeedbackChecks } from "./review-feedback-checks.js";

export interface MemoryContradiction {
  newer: string;
  newerUpdatedAtMs: number;
}

export interface MemoryView {
  /** Memories every view may show, with merged sections of hidden or deleted sources removed. */
  shown: MemoryRecord[];
  hidden: Array<{ record: MemoryRecord; exclusion: MemoryExclusion }>;
  /** Older memory name → the newer memory it possibly contradicts. */
  contradictions: ReadonlyMap<string, MemoryContradiction>;
  exclusions: readonly MemoryExclusion[];
  /** Review-feedback memories whose bound symbol changed or could not be checked (row 1714). */
  suppressed: Array<{ record: MemoryRecord; reason: string }>;
  /** Review-feedback memory name → the provenance line its recall carries. */
  reviewProvenance: ReadonlyMap<string, string>;
}

/**
 * `reviewChecks` (row 1714): the recall-time state of each review-feedback memory. A review memory
 * is shown only when its bound symbol is unchanged; without a check it is suppressed (fail closed).
 */
export function buildMemoryView(
  records: readonly MemoryRecord[],
  exclusions: readonly MemoryExclusion[],
  reviewChecks?: ReviewFeedbackChecks,
): MemoryView {
  const hidden: MemoryView["hidden"] = [];
  const visible: MemoryRecord[] = [];
  const suppressed: MemoryView["suppressed"] = [];
  const reviewProvenance = new Map<string, string>();
  for (const record of records) {
    const exclusion = memoryHiddenBy(record, exclusions);
    if (exclusion) {
      hidden.push({ record, exclusion });
      continue;
    }
    if (record.reviewFeedback) {
      const check = reviewChecks?.get(record.name);
      if (check?.state !== "unchanged") {
        suppressed.push({ record, reason: check ? check.reason : "not checked against the project's files" });
        continue;
      }
      reviewProvenance.set(record.name, reviewFeedbackProvenance(record.reviewFeedback, check));
    }
    visible.push(record);
  }
  const hiddenNames = new Set(hidden.map((entry) => entry.record.name));
  const deletedNames = new Set(exclusions.flatMap((exclusion) => (exclusion.kind === "deleted" ? [exclusion.name] : [])));
  // Merged sections that came from an excluded task or a deleted source task leave every view.
  const excludedTasks = new Set(
    exclusions.flatMap((exclusion) => (exclusion.kind === "task" || exclusion.kind === "sourceDeleted" ? [exclusion.taskId] : [])),
  );
  const shown = visible.map((record) => {
    const traceTask = new Map(record.mergedFrom.map((trace) => [trace.name, trace.task]));
    const body = stripMergedSections(
      record.body,
      (name) => hiddenNames.has(name) || deletedNames.has(name) || excludedTasks.has(traceTask.get(name) ?? "\u0000"),
    );
    return body === record.body ? record : { ...record, body };
  });
  const contradictions = new Map<string, MemoryContradiction>();
  const updatedAt = new Map(shown.map((record) => [record.name, record.updatedAtMs]));
  for (const conflict of findMemoryContradictions(shown)) {
    const older = conflict.names[0] === conflict.newer ? conflict.names[1] : conflict.names[0];
    contradictions.set(older, { newer: conflict.newer, newerUpdatedAtMs: updatedAt.get(conflict.newer) ?? 0 });
  }
  return { shown, hidden, contradictions, exclusions, suppressed, reviewProvenance };
}

/** A short hash of a memory's summary and text: changes whenever either changes. */
export function memoryContentRevision(record: Pick<MemoryRecord, "description" | "body">): string {
  return createHash("sha256").update(`${record.description}\n${record.body}`).digest("hex").slice(0, 12);
}

export function contradictionNote(contradiction: MemoryContradiction): string {
  return `Possibly contradicted by the newer memory ${contradiction.newer} (updated ${new Date(contradiction.newerUpdatedAtMs).toISOString().slice(0, 10)}): prefer it or ask the user.`;
}

/** The `<recalled_memory>` block input of a shown memory, with time, contradiction and revision. */
export function recalledBlockInput(
  record: MemoryRecord,
  view: Pick<MemoryView, "contradictions"> & Partial<Pick<MemoryView, "reviewProvenance">>,
  options: { nowMs: number; timeZone?: string; body?: string; layer?: string },
): Parameters<typeof formatRecalledMemoryBlock>[0] {
  const status = memoryEventStatus(record.event, options.nowMs, options.timeZone);
  const contradiction = view.contradictions.get(record.name);
  const review = view.reviewProvenance?.get(record.name);
  return {
    name: record.name,
    description: record.description,
    body: options.body ?? record.body,
    ...(record.type ? { type: record.type } : {}),
    layer: options.layer ?? record.layer,
    author: record.author,
    ...(record.originSessionId ? { task: record.originSessionId } : {}),
    updated: new Date(record.updatedAtMs).toISOString(),
    source: "files",
    ...(status ? { when: { state: status.state, range: status.range, label: status.label } } : {}),
    ...(contradiction ? { contradictedBy: { name: contradiction.newer, note: contradictionNote(contradiction) } } : {}),
    ...(review && record.reviewFeedback
      ? { review: { url: record.reviewFeedback.url, commit: record.reviewFeedback.commit, symbol: record.reviewFeedback.symbol.name, note: review } }
      : {}),
    rev: memoryContentRevision(record),
  };
}

const FRONTMATTER = /^---\s*\n[\s\S]*?---\s*\n?/u;

/**
 * The `MEMORY.md` content for the request: lines that link a hidden or deleted memory or hold an
 * excluded phrase are dropped, dated memories get their time label, possibly contradicted ones a
 * note, and a first line names today's date when any label was added.
 */
export function annotateMemoryIndex(content: string, view: MemoryView, options: { nowMs: number; timeZone?: string }): string {
  const frontmatter = FRONTMATTER.exec(content)?.[0] ?? "";
  const lines = content.slice(frontmatter.length).split("\n");
  const removed = new Set([
    ...view.hidden.map((entry) => entry.record.name),
    ...view.suppressed.map((entry) => entry.record.name),
    ...view.exclusions.flatMap((exclusion) => (exclusion.kind === "deleted" ? [exclusion.name] : [])),
  ]);
  const shownByName = new Map(view.shown.map((record) => [record.name, record]));
  let labelled = false;
  const kept: string[] = [];
  for (const line of lines) {
    const linked = linkedMemoryName(line);
    if ((linked !== undefined && removed.has(linked)) || lineHasExcludedPhrase(line, view.exclusions)) continue;
    const record = linked === undefined ? undefined : shownByName.get(linked);
    if (!record) {
      kept.push(line);
      continue;
    }
    const notes: string[] = [];
    const status = memoryEventStatus(record.event, options.nowMs, options.timeZone);
    if (status) notes.push(status.label);
    const contradiction = view.contradictions.get(record.name);
    if (contradiction) notes.push(`possibly outdated: see newer ${contradiction.newer}`);
    if (notes.length) labelled = true;
    kept.push(notes.length ? `${line.trimEnd()} [${notes.join("; ")}]` : line);
  }
  const body = kept.join("\n");
  if (!labelled) return `${frontmatter}${body}`;
  return `${frontmatter}Today is ${localDateKey(options.nowMs, options.timeZone)} (local date).\n${body}`;
}

const RECALLED_BLOCK = /<recalled_memory ([^>]*)>[\s\S]*?<\/recalled_memory>/gu;
const ATTRIBUTE = /([a-z_]+)="([^"]*)"/gu;

function decodeAttribute(value: string): string {
  return value.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

export const REVOKED_REMOVED_TEXT =
  "This memory was deleted, replaced or hidden by the user after it was recalled. Do not rely on it.";
export const REVOKED_CHANGED_TEXT =
  "This memory changed after it was recalled. Call MemoryRecall for the current version and do not rely on the earlier text.";

/**
 * Replaces recalled file blocks of memories that are no longer shown (deleted, replaced, hidden) or
 * whose text changed since, so a running task stops carrying them. Provider blocks are kept.
 */
export function redactRevokedRecalledBlocks(text: string, current: ReadonlyMap<string, string>): { text: string; changed: boolean } {
  if (!text.includes("<recalled_memory ")) return { text, changed: false };
  let changed = false;
  const next = text.replace(RECALLED_BLOCK, (block, rawAttributes: string) => {
    const attributes = new Map<string, string>();
    for (const match of rawAttributes.matchAll(ATTRIBUTE)) attributes.set(match[1]!, decodeAttribute(match[2]!));
    const name = attributes.get("name");
    if (!name || attributes.get("source") !== "files") return block;
    const revision = current.get(name);
    const removed = revision === undefined;
    const stale = !removed && attributes.has("rev") && attributes.get("rev") !== revision;
    if (!removed && !stale) return block;
    changed = true;
    return `<recalled_memory_revoked name="${escapeMemoryAttribute(name)}">${removed ? REVOKED_REMOVED_TEXT : REVOKED_CHANGED_TEXT}</recalled_memory_revoked>`;
  });
  return { text: next, changed };
}
