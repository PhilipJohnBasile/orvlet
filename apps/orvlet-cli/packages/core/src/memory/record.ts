// Memory file records (specs/agent-memory.md, "Record model"). Pure: parses and rewrites the
// Markdown memory files without I/O. A rewrite edits the YAML frontmatter as a document, so keys
// the store does not know (and their comments and order) stay exactly as written.

import { Document as YamlDocument, isMap, isScalar, parseDocument, type Document } from "yaml";

import { MEMORY_RECALL_TYPES, type MemoryRecallType } from "./recall/types.js";
import { frontmatterHasAliases } from "./frontmatter-aliases.js";
import { parseMemoryEvent, type MemoryEvent } from "./temporal.js";
import type { MemoryValidationStatus } from "./workspace-probes.js";
import { isSensitiveCategory, type SensitiveCategory } from "./sensitive.js";
import { reviewFeedbackBindingSchema, type ReviewFeedbackBinding } from "@orvlet/shared/review-feedback-memory";

/** One source of a consolidation merge (specs/memory-review-corrections.md, "Record additions"). */
export interface MemoryMergeTrace {
  name: string;
  /** The task that wrote the merged memory, when it was stamped. */
  task?: string;
  /** The merged memory's last change, `YYYY-MM-DD`. */
  at?: string;
}

export const MEMORY_LAYERS = ["identity", "pinned", "episodic", "semantic"] as const;
export type MemoryLayer = (typeof MEMORY_LAYERS)[number];

export const MEMORY_DEFAULT_SALIENCE = 0.5;
/** Names the store creates. */
export const MEMORY_NEW_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** Names the store accepts for files that already exist (the extraction agent may use `_` or capitals). */
export const MEMORY_EXISTING_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
export const MEMORY_INDEX_FILE_NAME = "MEMORY.md";

export interface MemoryRecord {
  name: string;
  description: string;
  type?: MemoryRecallType;
  layer: MemoryLayer;
  /** True when `metadata.layer` is written in the file (not a default). */
  layerExplicit: boolean;
  salience: number;
  body: string;
  updatedAtMs: number;
  /** Who wrote it (specs/agent-memory.md, "Provenance"): `metadata.author`, else inferred. */
  author: MemoryAuthor;
  /** The task that wrote it, when stamped. */
  originSessionId?: string;
  /** True when the user approved pinning it (`metadata.pinnedBy: user`). */
  pinApprovedByUser: boolean;
  /** A dated memory (`metadata.eventStart`/`eventEnd`), see temporal.ts. */
  event?: MemoryEvent;
  /** Memories this one corrected (`metadata.supersedes`). */
  supersedes: string[];
  /** The memory that replaced this one (`metadata.supersededBy`), set on archived copies. */
  supersededBy?: string;
  supersededAt?: string;
  /** Source traces of consolidation merges (`metadata.mergedFrom`). */
  mergedFrom: MemoryMergeTrace[];
  /** The user edited it in Settings (`metadata.editedBy: user`). */
  editedByUser: boolean;
  editedAt?: string;
  /** A resolved pull-request review comment bound to a commit and symbol (`metadata.reviewFeedback`, row 1714). */
  reviewFeedback?: ReviewFeedbackBinding;
  /** Sensitive categories the memory was saved under (`metadata.sensitive`, row 1765). */
  sensitive: SensitiveCategory[];
  /** Result of the read-only workspace probes at save time (`metadata.validation`, row 1993). */
  validation?: MemoryValidationStatus;
}

export type MemoryAuthor = "model" | "user";

/** A pinned memory is loaded into every request only when the user wrote it or approved pinning it. */
export function isUserApprovedPin(record: Pick<MemoryRecord, "layer" | "author" | "pinApprovedByUser">): boolean {
  return record.layer === "pinned" && (record.author === "user" || record.pinApprovedByUser);
}

export interface MemoryRecordPatch {
  description?: string;
  type?: MemoryRecallType;
  layer?: MemoryLayer;
  salience?: number;
  body?: string;
  /** Stamps `author: model` and the writing task (a change the model made). */
  modelWrite?: { sessionId?: string };
  /** `true` writes `pinnedBy: user`; `false` removes it. */
  pinApprovedByUser?: boolean;
  /** Writes `eventStart`/`eventEnd`; `null` removes both. */
  event?: MemoryEvent | null;
  /** Replaces `metadata.supersedes` (an empty list removes it). */
  supersedes?: string[];
  /** Marks the memory as replaced; `null` removes the mark. */
  supersededBy?: { name: string; at: string } | null;
  /** Replaces `metadata.mergedFrom` (an empty list removes it). */
  mergedFrom?: MemoryMergeTrace[];
  /** The user edited the memory in Settings (`editedBy: user`, `editedAt`). */
  userEdit?: { at: string };
  /**
   * The memory came from a memory snapshot (specs/memory-snapshots.md): writes `author: model` and
   * `importedFrom`, and removes the user-approval and task claims the snapshot carried.
   */
  importedFrom?: MemoryImportTrace;
  /** Sets `metadata.reviewFeedback` (row 1714). */
  reviewFeedback?: ReviewFeedbackBinding;
  /** Replaces `metadata.sensitive` (an empty list removes it). */
  sensitive?: readonly SensitiveCategory[];
  /** Sets `metadata.validation` (row 1993). */
  validation?: MemoryValidationStatus;
}

/** Where an imported memory came from (`metadata.importedFrom`, specs/memory-snapshots.md). */
export interface MemoryImportTrace {
  /** SHA-256 digest of the snapshot it was imported from. */
  snapshot: string;
  /** When it was imported, an ISO timestamp. */
  at: string;
  /** The author the snapshot claimed; a claim only, never trusted on import. */
  claimedAuthor: MemoryAuthor;
}

const FRONTMATTER_PATTERN = /^(﻿?---\n)([\s\S]*?)(\n---)(?=\n|$)/u;

export function isMemoryRecallType(value: unknown): value is MemoryRecallType {
  return typeof value === "string" && (MEMORY_RECALL_TYPES as readonly string[]).includes(value);
}

function isValidationStatus(value: unknown): value is MemoryValidationStatus {
  return value === "validated" || value === "contradicted" || value === "unverifiable";
}

export function isMemoryLayer(value: unknown): value is MemoryLayer {
  return typeof value === "string" && (MEMORY_LAYERS as readonly string[]).includes(value);
}

export function defaultMemoryLayer(type: MemoryRecallType | undefined): MemoryLayer {
  return type === "user" ? "identity" : "semantic";
}

/** A slug for a new memory: lowercase words joined by `-`, at most 64 characters. */
export function toMemorySlug(text: string): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/u, "");
  return slug;
}

export function clampSalience(value: number): number {
  if (!Number.isFinite(value)) return MEMORY_DEFAULT_SALIENCE;
  return Math.min(1, Math.max(0, Math.round(value * 1000) / 1000));
}

/** Parses a memory file's LF-normalized content. Never throws: an unreadable frontmatter reads as none. */
export function parseMemoryFile(name: string, content: string, updatedAtMs: number): MemoryRecord {
  const match = FRONTMATTER_PATTERN.exec(content);
  let data: Record<string, unknown> = {};
  let body = content;
  if (match) {
    body = content.slice(match[0].length);
    try {
      const document = parseDocument(match[2]!);
      // A frontmatter with aliases reads as none: provenance and pins must come from plain values.
      const parsed: unknown =
        document.errors.length === 0 && !frontmatterHasAliases(document) ? document.toJS() : undefined;
      if (isRecord(parsed)) data = parsed;
    } catch {
      data = {};
    }
  }
  const metadata = isRecord(data.metadata) ? data.metadata : {};
  const typeCandidate = metadata.type ?? data.type;
  const type = isMemoryRecallType(typeCandidate) ? typeCandidate : undefined;
  const layerCandidate = metadata.layer;
  const layerExplicit = isMemoryLayer(layerCandidate);
  const salienceCandidate = metadata.salience;
  const originSessionId =
    typeof metadata.originSessionId === "string" && metadata.originSessionId.trim() ? metadata.originSessionId.trim() : undefined;
  // A file without `author` is the model's when a task stamped it, otherwise the user's own.
  const author: MemoryAuthor =
    metadata.author === "model" || metadata.author === "user" ? metadata.author : originSessionId ? "model" : "user";
  const event = parseMemoryEvent(metadata.eventStart, metadata.eventEnd);
  const supersededBy = memoryNameValue(metadata.supersededBy);
  const reviewFeedback = reviewFeedbackBindingSchema.safeParse(metadata.reviewFeedback);
  return {
    ...(reviewFeedback.success ? { reviewFeedback: reviewFeedback.data } : {}),
    sensitive: Array.isArray(metadata.sensitive) ? metadata.sensitive.filter(isSensitiveCategory) : [],
    ...(isValidationStatus(metadata.validation) ? { validation: metadata.validation } : {}),
    author,
    ...(originSessionId ? { originSessionId } : {}),
    pinApprovedByUser: metadata.pinnedBy === "user",
    ...(event ? { event } : {}),
    supersedes: memoryNameList(metadata.supersedes),
    ...(supersededBy ? { supersededBy } : {}),
    ...(typeof metadata.supersededAt === "string" ? { supersededAt: metadata.supersededAt } : {}),
    mergedFrom: mergeTraces(metadata.mergedFrom),
    editedByUser: metadata.editedBy === "user",
    ...(typeof metadata.editedAt === "string" ? { editedAt: metadata.editedAt } : {}),
    name,
    description: typeof data.description === "string" ? data.description.trim() : "",
    ...(type ? { type } : {}),
    layer: layerExplicit ? layerCandidate : defaultMemoryLayer(type),
    layerExplicit,
    salience:
      typeof salienceCandidate === "number" ? clampSalience(salienceCandidate) : MEMORY_DEFAULT_SALIENCE,
    body: body.replace(/^\n+/u, "").replace(/\s+$/u, ""),
    updatedAtMs,
  };
}

/** Content of a new memory file in the format the memory section of the system prompt describes. */
export function createMemoryFileContent(input: {
  name: string;
  description: string;
  type?: MemoryRecallType;
  layer?: MemoryLayer;
  salience?: number;
  body: string;
  modelWrite?: { sessionId?: string };
  pinApprovedByUser?: boolean;
  event?: MemoryEvent;
  supersedes?: string[];
  reviewFeedback?: ReviewFeedbackBinding;
  sensitive?: readonly SensitiveCategory[];
  validation?: MemoryValidationStatus;
}): string {
  const document = new YamlDocument({});
  document.set("name", input.name);
  document.set("description", input.description);
  const metadata: Record<string, unknown> = {};
  if (input.modelWrite) {
    metadata.node_type = "memory";
    metadata.author = "model";
    if (input.modelWrite.sessionId) metadata.originSessionId = input.modelWrite.sessionId;
  }
  if (input.pinApprovedByUser) metadata.pinnedBy = "user";
  if (input.type) metadata.type = input.type;
  if (input.layer && input.layer !== defaultMemoryLayer(input.type)) metadata.layer = input.layer;
  if (input.salience !== undefined && clampSalience(input.salience) !== MEMORY_DEFAULT_SALIENCE) {
    metadata.salience = clampSalience(input.salience);
  }
  if (input.event) {
    metadata.eventStart = input.event.start;
    if (input.event.end) metadata.eventEnd = input.event.end;
  }
  if (input.supersedes?.length) metadata.supersedes = [...input.supersedes];
  if (input.reviewFeedback) metadata.reviewFeedback = structuredClone(input.reviewFeedback);
  if (input.sensitive?.length) metadata.sensitive = [...input.sensitive];
  if (input.validation) metadata.validation = input.validation;
  if (Object.keys(metadata).length > 0) document.set("metadata", metadata);
  return `---\n${stringifyFrontmatter(document)}\n---\n\n${input.body.trim()}\n`;
}

/**
 * Applies a patch to an existing file. Unknown keys, comments and key order in the frontmatter and
 * the body (unless the patch replaces it) are kept. A file without frontmatter gains one.
 */
export function updateMemoryFileContent(
  content: string,
  input: { name: string; patch: MemoryRecordPatch },
): string {
  const match = FRONTMATTER_PATTERN.exec(content);
  let document: Document;
  let rest: string;
  if (match) {
    document = parseDocument(match[2]!);
    if (document.errors.length > 0 || (document.contents !== null && !isMap(document.contents))) {
      throw new Error(`The frontmatter of ${input.name}.md is not a YAML mapping; edit the file directly.`);
    }
    if (document.contents === null) document = new YamlDocument({});
    rest = content.slice(match[0].length);
  } else {
    document = new YamlDocument({});
    document.set("name", input.name);
    rest = content.length > 0 ? `\n\n${content.replace(/^\n+/u, "")}` : "";
  }
  const { patch } = input;
  if (patch.description !== undefined) document.set("description", patch.description);
  const metadataNeeded =
    patch.type !== undefined ||
    patch.layer !== undefined ||
    patch.salience !== undefined ||
    patch.modelWrite !== undefined ||
    patch.pinApprovedByUser !== undefined ||
    patch.event !== undefined ||
    patch.supersedes !== undefined ||
    patch.supersededBy !== undefined ||
    patch.mergedFrom !== undefined ||
    patch.userEdit !== undefined ||
    patch.importedFrom !== undefined ||
    patch.reviewFeedback !== undefined ||
    patch.sensitive !== undefined;
  if (metadataNeeded) {
    // A YAML node, not a plain object: `get(…, true)` must return a map to edit.
    if (document.get("metadata", true) === undefined) document.set("metadata", document.createNode({}));
    const metadata = document.get("metadata", true);
    if (!isMap(metadata)) {
      throw new Error(`The metadata of ${input.name}.md is not a mapping; edit the file directly.`);
    }
    if (patch.type !== undefined) {
      metadata.set("type", patch.type);
      // A top-level `type` (older files) would shadow nothing but confuse readers; keep it in step.
      const topLevelType = document.get("type", true);
      if (isScalar(topLevelType)) document.set("type", patch.type);
    }
    if (patch.layer !== undefined) metadata.set("layer", patch.layer);
    if (patch.salience !== undefined) metadata.set("salience", clampSalience(patch.salience));
    if (patch.modelWrite) {
      metadata.set("author", "model");
      if (patch.modelWrite.sessionId) metadata.set("originSessionId", patch.modelWrite.sessionId);
    }
    if (patch.pinApprovedByUser === true) metadata.set("pinnedBy", "user");
    if (patch.pinApprovedByUser === false) metadata.delete("pinnedBy");
    if (patch.reviewFeedback) metadata.set("reviewFeedback", document.createNode(structuredClone(patch.reviewFeedback)));
    if (patch.validation) metadata.set("validation", patch.validation);
    if (patch.sensitive !== undefined) {
      if (patch.sensitive.length > 0) metadata.set("sensitive", [...patch.sensitive]);
      else metadata.delete("sensitive");
    }
    applyRevisionPatch(metadata, patch);
  }
  const body = patch.body !== undefined ? `\n\n${patch.body.trim()}\n` : rest;
  const opening = match ? match[1]! : "---\n";
  return `${opening}${stringifyFrontmatter(document)}\n---${body}`;
}

/** Time, correction, merge-trace and user-edit keys (specs/memory-review-corrections.md). */
function applyRevisionPatch(metadata: { set(key: string, value: unknown): void; delete(key: string): boolean }, patch: MemoryRecordPatch): void {
  if (patch.event === null) {
    metadata.delete("eventStart");
    metadata.delete("eventEnd");
  } else if (patch.event) {
    metadata.set("eventStart", patch.event.start);
    if (patch.event.end) metadata.set("eventEnd", patch.event.end);
    else metadata.delete("eventEnd");
  }
  if (patch.supersedes !== undefined) {
    if (patch.supersedes.length > 0) metadata.set("supersedes", [...patch.supersedes]);
    else metadata.delete("supersedes");
  }
  if (patch.supersededBy === null) {
    metadata.delete("supersededBy");
    metadata.delete("supersededAt");
  } else if (patch.supersededBy) {
    metadata.set("supersededBy", patch.supersededBy.name);
    metadata.set("supersededAt", patch.supersededBy.at);
  }
  if (patch.mergedFrom !== undefined) {
    if (patch.mergedFrom.length > 0) {
      metadata.set(
        "mergedFrom",
        patch.mergedFrom.map((trace) => ({ name: trace.name, ...(trace.task ? { task: trace.task } : {}), ...(trace.at ? { at: trace.at } : {}) })),
      );
    } else metadata.delete("mergedFrom");
  }
  if (patch.userEdit) {
    metadata.set("editedBy", "user");
    metadata.set("editedAt", patch.userEdit.at);
  }
  if (patch.importedFrom) {
    // A snapshot proves its bytes, not who wrote them: user claims become the model's.
    metadata.set("author", "model");
    for (const key of ["pinnedBy", "editedBy", "editedAt", "originSessionId"]) metadata.delete(key);
    metadata.set("importedFrom", {
      snapshot: patch.importedFrom.snapshot,
      at: patch.importedFrom.at,
      claimedAuthor: patch.importedFrom.claimedAuthor,
    });
  }
}

function memoryNameValue(value: unknown): string | undefined {
  return typeof value === "string" && MEMORY_EXISTING_NAME_PATTERN.test(value.trim()) ? value.trim() : undefined;
}

function memoryNameList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(memoryNameValue).filter((name): name is string => name !== undefined))];
}

function mergeTraces(value: unknown): MemoryMergeTrace[] {
  if (!Array.isArray(value)) return [];
  const traces: MemoryMergeTrace[] = [];
  for (const entry of value) {
    const name = isRecord(entry) ? memoryNameValue(entry.name) : memoryNameValue(entry);
    if (!name) continue;
    const task = isRecord(entry) && typeof entry.task === "string" && entry.task.trim() ? entry.task.trim() : undefined;
    const at = isRecord(entry) && typeof entry.at === "string" ? entry.at : undefined;
    traces.push({ name, ...(task ? { task } : {}), ...(at ? { at } : {}) });
  }
  return traces;
}

function stringifyFrontmatter(document: Document): string {
  return document.toString({ lineWidth: 0 }).replace(/\n+$/u, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
