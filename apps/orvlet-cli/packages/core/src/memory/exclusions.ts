// Explicit memory exclusions (specs/memory-review-corrections.md, "Explicit exclusions"). Pure:
// which memories a phrase, task or deleted-memory exclusion hides, and which writes it refuses.
// Exclusions live in `.memory-state.json`; only the user removes one.

import { createHash, randomBytes } from "node:crypto";

import { tokenJaccard, tokenizeMemoryText } from "./ranking.js";
import { MemoryStoreError } from "./store-guards.js";
import type { MemoryRecord } from "./record.js";

export const MEMORY_EXCLUSION_LIMIT = 500;
const PHRASE_MIN = 2;
const PHRASE_MAX = 100;
const DELETED_SIMILARITY = 0.5;
const DELETED_MIN_WORDS = 3;
const FINGERPRINT_LIMIT = 400;
const ID_PATTERN = /^[a-f0-9]{12}$/u;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

export type MemoryExclusion =
  | { id: string; kind: "phrase"; phrase: string; createdAt: number }
  | { id: string; kind: "task"; taskId: string; createdAt: number }
  /** The task (a memory source) was deleted; memories derived only from it are hidden for review. */
  | { id: string; kind: "sourceDeleted"; taskId: string; createdAt: number }
  | { id: string; kind: "deleted"; name: string; salt: string; fingerprint: string[]; createdAt: number };

export type MemoryExclusionInput =
  | { kind: "phrase"; phrase: string }
  | { kind: "task"; taskId: string }
  | { kind: "sourceDeleted"; taskId: string };

/** A refused exclusion; a store error, so the tools report its message as is. */
export class MemoryExclusionError extends MemoryStoreError {}

export function newExclusionId(): string {
  return randomBytes(6).toString("hex");
}

/** Whole-word tokens of a text, stop words kept (a phrase such as "out of office" stays whole). */
export function phraseWords(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** A phrase as stored: whitespace collapsed; refused when it is too short, too long or has no words. */
export function normalizeExclusionPhrase(phrase: string): string {
  const collapsed = phrase.replace(/\s+/gu, " ").trim();
  if (collapsed.length < PHRASE_MIN || collapsed.length > PHRASE_MAX || phraseWords(collapsed).length === 0) {
    throw new MemoryExclusionError(`A phrase to exclude has ${PHRASE_MIN} to ${PHRASE_MAX} characters and at least one word.`);
  }
  return collapsed;
}

export function normalizeExclusionTaskId(taskId: string): string {
  const trimmed = taskId.trim();
  if (!trimmed || trimmed.length > 200 || /[\s/\\]/u.test(trimmed)) throw new MemoryExclusionError("That is not a task id.");
  return trimmed;
}

function containsWords(words: readonly string[], phrase: readonly string[]): boolean {
  if (phrase.length === 0 || phrase.length > words.length) return false;
  outer: for (let start = 0; start + phrase.length <= words.length; start += 1) {
    for (let offset = 0; offset < phrase.length; offset += 1) {
      if (words[start + offset] !== phrase[offset]) continue outer;
    }
    return true;
  }
  return false;
}

/** True when the text holds the phrase as a whole-word sequence, ignoring case. */
export function textContainsPhrase(text: string, phrase: string): boolean {
  return containsWords(phraseWords(text), phraseWords(phrase));
}

function recordText(record: Pick<MemoryRecord, "name" | "description" | "body">): string {
  return `${record.name.replace(/[-_]+/gu, " ")}\n${record.description}\n${record.body}`;
}

function hashWord(salt: string, word: string): string {
  return createHash("sha256").update(`${salt}:${word}`).digest("hex").slice(0, 16);
}

/** The salted word hashes a deletion keeps instead of the deleted text. */
export function memoryFingerprint(record: Pick<MemoryRecord, "name" | "description" | "body">, salt: string): string[] {
  return [...new Set(tokenizeMemoryText(recordText(record)))].slice(0, FINGERPRINT_LIMIT).map((word) => hashWord(salt, word));
}

/** A folder's deletions share one salt, so each memory is hashed once per view, not once per deletion. */
export function newFingerprintSalt(): string {
  return randomBytes(8).toString("hex");
}

const fingerprints = new WeakMap<object, Map<string, string[]>>();

function cachedFingerprint(record: Pick<MemoryRecord, "name" | "description" | "body">, salt: string): string[] {
  let bySalt = fingerprints.get(record);
  if (!bySalt) {
    bySalt = new Map();
    fingerprints.set(record, bySalt);
  }
  let words = bySalt.get(salt);
  if (!words) {
    words = memoryFingerprint(record, salt);
    bySalt.set(salt, words);
  }
  return words;
}

export function deletedExclusionFor(
  record: Pick<MemoryRecord, "name" | "description" | "body">,
  now: number,
  salt: string = newFingerprintSalt(),
): MemoryExclusion {
  return { id: newExclusionId(), kind: "deleted", name: record.name, salt, fingerprint: memoryFingerprint(record, salt), createdAt: now };
}

function matchesDeleted(record: Pick<MemoryRecord, "name" | "description" | "body">, exclusion: Extract<MemoryExclusion, { kind: "deleted" }>): boolean {
  if (record.name.toLowerCase() === exclusion.name.toLowerCase()) return true;
  if (exclusion.fingerprint.length < DELETED_MIN_WORDS) return false;
  const words = cachedFingerprint(record, exclusion.salt);
  return words.length >= DELETED_MIN_WORDS && tokenJaccard(words, exclusion.fingerprint) >= DELETED_SIMILARITY;
}

/**
 * True when every source of a memory is a deleted task: it was written in a deleted task, the user
 * never edited or kept it, and no merged section came from a task that still exists. A memory with
 * any other source survives (its merged sections from the deleted task are removed by the view).
 */
function onlySourcesDeleted(
  record: Pick<MemoryRecord, "originSessionId"> & Partial<Pick<MemoryRecord, "mergedFrom" | "editedByUser">>,
  deletedTasks: ReadonlySet<string>,
): boolean {
  if (!record.originSessionId || !deletedTasks.has(record.originSessionId) || record.editedByUser === true) return false;
  return !(record.mergedFrom ?? []).some((trace) => trace.task !== undefined && !deletedTasks.has(trace.task));
}

/** The exclusion that hides a memory, if any (phrase, then task, then deleted source, then deleted). */
export function memoryHiddenBy(
  record: Pick<MemoryRecord, "name" | "description" | "body" | "originSessionId"> & Partial<Pick<MemoryRecord, "mergedFrom" | "editedByUser">>,
  exclusions: readonly MemoryExclusion[],
): MemoryExclusion | undefined {
  const text = recordText(record);
  for (const exclusion of exclusions) {
    if (exclusion.kind === "phrase" && textContainsPhrase(text, exclusion.phrase)) return exclusion;
  }
  for (const exclusion of exclusions) {
    if (exclusion.kind === "task" && record.originSessionId === exclusion.taskId) return exclusion;
  }
  const deletedTasks = new Set(exclusions.flatMap((exclusion) => (exclusion.kind === "sourceDeleted" ? [exclusion.taskId] : [])));
  if (deletedTasks.size > 0 && onlySourcesDeleted(record, deletedTasks)) {
    return exclusions.find((exclusion) => exclusion.kind === "sourceDeleted" && exclusion.taskId === record.originSessionId);
  }
  for (const exclusion of exclusions) {
    if (exclusion.kind === "deleted" && matchesDeleted(record, exclusion)) return exclusion;
  }
  return undefined;
}

/** The English refusal for a write an exclusion forbids, or undefined when the write may go on. */
export function exclusionWriteRefusal(
  record: Pick<MemoryRecord, "name" | "description" | "body">,
  exclusions: readonly MemoryExclusion[],
): string | undefined {
  const hidden = memoryHiddenBy(record, exclusions);
  if (!hidden) return undefined;
  if (hidden.kind === "phrase") {
    return `The user asked not to remember anything about "${hidden.phrase}", so this memory was not saved. They can remove that exclusion in Settings → Memory.`;
  }
  if (hidden.kind === "deleted") {
    return `The user deleted a memory like this on ${new Date(hidden.createdAt).toISOString().slice(0, 10)}, so it is not saved again. They can allow it again in Settings → Memory.`;
  }
  if (hidden.kind === "sourceDeleted") {
    return "The user deleted the task this memory came from, so it is not saved. They can keep earlier memories from it in Settings → Memory.";
  }
  return "The user excluded this task as a memory source, so nothing from it is saved. They can remove that exclusion in Settings → Memory.";
}

/** True when a provider's recalled memory falls under a phrase or deleted-memory exclusion. */
export function isRecalledTextExcluded(memory: { name: string; description: string; body: string }, exclusions: readonly MemoryExclusion[]): boolean {
  const hidden = memoryHiddenBy(memory, exclusions);
  return hidden !== undefined && hidden.kind !== "task" && hidden.kind !== "sourceDeleted";
}

/** Index lines that hold an excluded phrase are dropped from the request context. */
export function lineHasExcludedPhrase(line: string, exclusions: readonly MemoryExclusion[]): boolean {
  return exclusions.some((exclusion) => exclusion.kind === "phrase" && textContainsPhrase(line, exclusion.phrase));
}

/** Parses the stored list; invalid entries are dropped. */
export function parseMemoryExclusions(value: unknown): MemoryExclusion[] {
  if (!Array.isArray(value)) return [];
  const parsed: MemoryExclusion[] = [];
  for (const entry of value.slice(0, MEMORY_EXCLUSION_LIMIT)) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Record<string, unknown>;
    const id = typeof candidate.id === "string" && ID_PATTERN.test(candidate.id) ? candidate.id : undefined;
    const createdAt = typeof candidate.createdAt === "number" && Number.isFinite(candidate.createdAt) ? candidate.createdAt : undefined;
    if (!id || createdAt === undefined) continue;
    if (candidate.kind === "phrase" && typeof candidate.phrase === "string") {
      try {
        parsed.push({ id, kind: "phrase", phrase: normalizeExclusionPhrase(candidate.phrase), createdAt });
      } catch {
        // An invalid phrase is dropped.
      }
    } else if (candidate.kind === "task" && typeof candidate.taskId === "string" && candidate.taskId.trim()) {
      parsed.push({ id, kind: "task", taskId: candidate.taskId.trim(), createdAt });
    } else if (candidate.kind === "sourceDeleted" && typeof candidate.taskId === "string" && candidate.taskId.trim()) {
      parsed.push({ id, kind: "sourceDeleted", taskId: candidate.taskId.trim(), createdAt });
    } else if (
      candidate.kind === "deleted" &&
      typeof candidate.name === "string" &&
      NAME_PATTERN.test(candidate.name) &&
      typeof candidate.salt === "string" &&
      Array.isArray(candidate.fingerprint)
    ) {
      const fingerprint = candidate.fingerprint.filter((word): word is string => typeof word === "string" && /^[a-f0-9]{16}$/u.test(word));
      parsed.push({ id, kind: "deleted", name: candidate.name, salt: candidate.salt, fingerprint: fingerprint.slice(0, FINGERPRINT_LIMIT), createdAt });
    }
  }
  return parsed;
}

/** The English label Settings and MemoryReflect show for an exclusion. */
export function describeExclusion(exclusion: MemoryExclusion): string {
  if (exclusion.kind === "phrase") return `Never remember "${exclusion.phrase}"`;
  if (exclusion.kind === "task") return `Memories from task ${exclusion.taskId}`;
  if (exclusion.kind === "sourceDeleted") return `Source task deleted (${exclusion.taskId}): Edit to keep, or Delete`;
  return `Deleted memory "${exclusion.name}"`;
}
