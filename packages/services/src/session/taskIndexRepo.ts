import {
  EncryptedStorageLockedError,
  isSealedStorageValue,
} from "@orvlet/shared/storage-encryption";
import {
  hostStorageKeyGate,
  openSessionEmbeddingValue,
  openTaskValue,
  readTaskStorageGuard,
  sealSessionEmbeddingValue,
  sealTaskValue,
} from "#src/encryptedStorage/taskIndexCipher.js";
import { searchDecryptedTaskRows } from "#src/encryptedStorage/taskIndexMemorySearch.js";
import {
  isTasksStorageMigrated,
  isTasksStoragePrepared,
} from "#src/session/tasksDatabase/prepared.js";
import {
  SqliteWriteBatcher,
  type SqliteWriteBatcherOptions,
  type SqliteWriteBatcherStats,
} from "#src/session/tasksDatabase/writeBatcher.js";
/* eslint-disable max-lines -- task index storage center maintains the sqlite schema; question and status are written, and once migration is stable, responsibilities are split by reading and writing. */
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import {
  isRemoteWorkspaceIdentity,
  ORVLET_AGENT_PROVIDER,
  orvletTaskMetaSchema,
  resolveWorkspaceKey,
  CRON_DEFAULT_GROUP_ID,
  appendAppControlWorkflowGate,
  canCompleteAppControlWorker,
  formatTaskReadRevision,
  taskReadReceiptOf,
  type TaskReadReceipt,
  type TaskReadReceiptUpdateResult,
  type AppControlWorkflowGate,
  type OrvletProvider,
  type OrvletTaskMeta,
} from "@orvlet/shared";
import type {
  OrvletTaskListQuery,
  OrvletTaskListResult,
  OrvletTaskListItem,
} from "#src/session/orvletTaskListTypes.js";
import type {
  OrvletGroupedTaskRef,
  OrvletGroupedTaskView,
  OrvletGroupedTaskViewNode,
  OrvletGroupedTaskViewOrderInput,
  OrvletGroupedTaskViewQuery,
  OrvletGroupedTaskViewStructure,
  OrvletGroupedTaskViewStructureMember,
  OrvletGroupedTaskViewStructureTopOrder,
  OrvletGroupedTaskViewTopLevelNodeRef,
  OrvletProjectMirrorCollectionsPreview,
  OrvletTaskGroup,
  OrvletTaskGroupColor,
} from "#src/session/orvletTaskListTypes.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { getTasksIndexDatabasePath } from "#src/paths.js";
import { runTasksDatabaseMigrations } from "#src/session/tasksDatabase/migrations.js";
import {
  compactDeletedTaskContent,
  deleteTombstonedTaskContent,
  tombstoneMeta,
} from "#src/session/taskIndexTombstone.js";
import {
  closeSuggestedTask,
  deleteTaskAnnotations,
  insertSuggestedTask,
  listChapterPins,
  listSuggestedTasks,
  pinChapter,
  unpinChapter,
} from "#src/session/taskAnnotationsStore.js";
import {
  deleteTaskProviderAccounts,
  getTaskProviderAccountId,
  setTaskProviderAccountId,
} from "#src/session/taskProviderAccountStore.js";
import type {
  ChapterPinRecord,
  OrvletEmbedTextsResponse,
  SuggestedTaskRecord,
} from "@orvlet/shared";
import {
  buildSessionEmbeddingSource,
  cosineSimilarity,
  decodeSessionEmbedding,
  encodeSessionEmbedding,
  isUsableEmbedding,
  reciprocalRankFusionScore,
  SESSION_SEARCH_EMBEDDING_BACKFILL_LIMIT,
  SESSION_SEARCH_SEMANTIC_FLOOR,
  SESSION_SEARCH_VECTOR_SCAN_PAGE_SIZE,
} from "#src/session/sessionEmbeddingVectors.js";
import {
  CROSS_SESSION_INBOX_LIMIT,
  CROSS_SESSION_MESSAGE_LIMIT,
  CROSS_SESSION_RECEIPT_MAX_AGE_MS,
  openCrossSessionMessagePayload,
  sealCrossSessionMessagePayload,
  type CrossSessionInboundPolicy,
  type CrossSessionMessagePayload,
  type CrossSessionMessageState,
  type CrossSessionPendingMessage,
} from "#src/session/crossSessionMessageStore.js";

/** A task of one workspace: the key is `workspaceIdentity?.trim() || workspacePath`. */
export interface TaskAnnotationScope {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}
import {
  formatPullRequestLink,
  parsePullRequestReference,
  pullRequestLinkMatches,
} from "@orvlet/shared/pull-request-reference";
import {
  buildTaskSearchMatchExpression,
  extractTaskSearchWords,
  TASK_SEARCH_BM25_WEIGHTS,
} from "#src/session/taskSearchQuery.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

function appendOrvletAgentIndexedProviderFilter(
  where: string[],
  args: Array<string | number>,
  provider: OrvletProvider,
): void {
  // The list filters by the current runtime provider; historical import sources do not change this boundary.
  where.push("provider = ?");
  args.push(provider);
}
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

interface TaskIndexRow {
  workspace_key: string;
  workspace_path: string;
  workspace_identity: string | null;
  task_id: string;
  title: string;
  task_status: string | null;
  provider: string | null;
  mode: string;
  model: string | null;
  migration_source: string | null;
  forked_from_task_id: string | null;
  cron_automation_id: string | null;
  off_peak_task_id: string | null;
  created_at: number;
  updated_at: number;
  unread_at: number | null;
  last_unread_at: number;
  /** Revision counter of the read/unread receipt (tasks migration 0020, ledger row 1840). */
  read_revision?: number | null;
  last_user_message_at?: number | null;
  pinned: number;
  archived: number;
  deleted: number;
  title_overridden: number;
  searchable_text: string;
  /** The search text, encrypted, while the index is in encrypted mode (specs/encrypted-storage.md). */
  sealed_text?: string | null;
  meta_json: string;
}

interface TaskGroupRow {
  group_id: string;
  title: string;
  color: string;
  description?: string | null;
  created_at: number;
  updated_at: number;
}

interface TaskGroupMemberRow {
  group_id: string;
  workspace_key: string;
  workspace_path: string;
  workspace_identity: string | null;
  task_id: string;
  sort_order: number | null;
  added_at: number;
  created_at: number;
  updated_at: number;
}

interface TaskGroupViewNodeOrderRow {
  node_type: "group" | "task";
  node_key: string;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

interface TaskGroupWorkspaceBootstrapRow {
  workspace_key: string;
  group_id: string | null;
}

interface WorkspaceBootstrapScope {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

interface TaskIndexWriteRecord {
  meta: OrvletTaskMeta;
  pinned: boolean;
  archived: boolean;
  deleted: boolean;
  titleOverridden: boolean;
  // Only unread exclusive write routes can modify existing lines; other metadata/snapshot updates must preserve the existing CAS marker.
  writeUnreadAt?: boolean;
  // searchableText is optional: passing undefined means preserving the existing value.
  // This way, when applyAgentPatch / updateTaskState has no such messages, the above text does not clear the indexed original text.
  searchableText?: string;
}

interface TaskIndexStatePatch {
  workerCompletionRequestId?: string;
  pinned?: boolean;
  archived?: boolean;
  deleted?: boolean;
  title?: string;
  titleOverridden?: boolean;
  unreadAt?: number;
  /** "in" semantics like unreadAt: present and undefined clears the done flag. */
  completedAt?: number;
  model?: string;
  status?: OrvletTaskMeta["status"];
  lastError?: OrvletTaskMeta["lastError"];
  target?: OrvletTaskMeta["target"];
  updatedAt?: number;
  /** "in" semantics: the task whose archive cascade archived this one; undefined clears it. */
  archivedWithTaskId?: string;
  /** "in" semantics: the user's nesting (specs/nested-sessions-hierarchy.md); null/undefined clears the parent. */
  parentTaskId?: string | null;
  /** Row 3176 task tags ("in" semantics): present replaces, undefined clears. */
  tags?: string[];
  /** Row 2566: the parent's workspace when it is not this task's own; null/undefined clears it. */
  parentWorkspace?: { workspacePath: string; workspaceIdentity?: string } | null;
  siblingOrder?: number;
  providerBrand?: string;
  startupPhase?: string;
  parkedOnSubagents?: boolean;
  activeSubagentCount?: number;
}

// Key business logic: chat content search only needs matchable text; there is no need to store the full, overlong session unboundedly in the sqlite index.
// This is the way to avoid long-term tasks tasks-index.sqlite Expand to affect the start and list queries.
const TASK_SEARCH_TEXT_MAX_CHARS = 200_000;
const TASK_SEARCH_SNIPPET_PREFIX_RADIUS = 20;
const TASK_SEARCH_SNIPPET_SUFFIX_RADIUS = 72;
const TASK_SEARCH_SNIPPET_MAX_CHARS = 140;
const TASK_SEARCH_SNIPPET_LIMIT = 4;
const GROUPED_TASK_ORDER_STEP = 1000;
const GROUPED_WORKSPACE_BOOTSTRAP_ONCE_KEY = "__orvlet_internal_grouped_workspace_bootstrap_once__";
const DEFAULT_TASK_GROUP_COLOR: OrvletTaskGroupColor = "gray";

const logger = createServiceLogger("task-index-repo");

function workspaceKey(params: { workspacePath: string; workspaceIdentity?: string }): string {
  return resolveWorkspaceKey(params);
}

function isTerminalTaskStatus(status: OrvletTaskMeta["status"]): boolean {
  return status === "completed" || status === "error" || status === "stopped";
}

function shouldPreserveNewerTerminalStatus(
  existingMeta: OrvletTaskMeta | null,
  incomingMeta: OrvletTaskMeta,
): boolean {
  if (!existingMeta || !isTerminalTaskStatus(existingMeta.status)) {
    return false;
  }
  // A run-state snapshot cannot tell a stopped turn from a completed one (its session status is
  // only "completed"); the terminal transition wrote `stopped`, so a snapshot's "completed" keeps it.
  // A later turn goes through the terminal transition again and writes its own result.
  if (existingMeta.status === "stopped" && incomingMeta.status === "completed") {
    return true;
  }
  if (incomingMeta.status && incomingMeta.status !== "running") {
    return false;
  }
  return existingMeta.updatedAt > incomingMeta.updatedAt;
}

function resolveTaskIndexRowWorkspaceIdentity(row: TaskIndexRow): string | undefined {
  const columnIdentity = row.workspace_identity?.trim();
  if (columnIdentity === row.workspace_key) {
    return columnIdentity;
  }
  // workspace_key is SQLite The real basis of the query with the main key isolation; as long as it is a single format remote identity,
  // The return value must be consistent with it, not to allow the remaining workspace_identity Lines project the entity to another remote end.
  if (isRemoteWorkspaceIdentity(row.workspace_key)) {
    return row.workspace_key;
  }
  // identity Projects cannot be adopted when the key is not consistent with the main key, nor can the remote entity be returned workspacePath,
  // Otherwise the different distances of the same path will be on the side bar activity join The time series.
  return undefined;
}

/** Title shown for a task whose encrypted content cannot be opened (specs/encrypted-storage.md). */
export const ENCRYPTED_TASK_TITLE = "Encrypted task";

function openedTitle(row: TaskIndexRow): string {
  try {
    return openTaskValue(row.task_id, "title", row.title);
  } catch (error) {
    if (error instanceof EncryptedStorageLockedError) return ENCRYPTED_TASK_TITLE;
    throw error;
  }
}

/** The task's search text: the encrypted copy when there is one, never ciphertext. */
function rowSearchableText(row: TaskIndexRow): string {
  if (row.sealed_text) {
    try {
      return openTaskValue(row.task_id, "sealed_text", row.sealed_text);
    } catch (error) {
      if (error instanceof EncryptedStorageLockedError) return "";
      throw error;
    }
  }
  return row.searchable_text;
}

function sessionEmbeddingSource(row: TaskIndexRow): { text: string; sourceDigest: string } | null {
  const title = openedTitle(row);
  const text = rowSearchableText(row);
  const titleLocked = isSealedStorageValue(row.title) && title === ENCRYPTED_TASK_TITLE;
  const textLocked = Boolean(
    row.sealed_text && isSealedStorageValue(row.sealed_text) && text === "",
  );
  if (titleLocked || textLocked) return null;
  const source = buildSessionEmbeddingSource(title, text);
  return source.text.trim() ? source : null;
}

function rowToMeta(row: TaskIndexRow): OrvletTaskMeta {
  const workspaceIdentity = resolveTaskIndexRowWorkspaceIdentity(row);
  let metaJson: string;
  try {
    metaJson = openTaskValue(row.task_id, "meta_json", row.meta_json);
  } catch (error) {
    if (!(error instanceof EncryptedStorageLockedError)) throw error;
    // Locked content is never shown or guessed; the task keeps only its plaintext columns.
    return lockedRowToMeta(row, workspaceIdentity);
  }
  try {
    const parsed = orvletTaskMetaSchema.safeParse(JSON.parse(metaJson));
    if (parsed.success) {
      return {
        ...(parsed.data as OrvletTaskMeta),
        // SQLite Use these fields to search and isolate entities, old meta_json in identity
        // It may be missing or belonging to the old remote. when reading must be consistent with the master key project, sessions-index The talent
        // by workspaceKey + taskId Added running activity.
        taskId: row.task_id,
        workspacePath: row.workspace_path,
        workspaceIdentity,
        // unread is tasks-index Product shell state; the scale column must be covered that may be from other Host The Old meta_json.
        unreadAt: row.unread_at ?? undefined,
        readRevision: formatTaskReadRevision(row.read_revision ?? 0),
        lastUserMessageAt: row.last_user_message_at ?? undefined,
        // The index owns the done flag (specs/task-quick-actions.md §3): 0 = explicitly not completed.
        completedAt: parsed.data.completedAt || 0,
        // cron Identity of meta_json for the purposes; cron_automation_id Column is index projection, only to the bottom:
        // The History meta_json The field may not yet be filled back in the reader and the next time it is written it will be automatically filled back meta_json.
        cronAutomationId: parsed.data.cronAutomationId ?? row.cron_automation_id ?? undefined,
        // off-peak identity strategy: meta_json to the bottom, to the bottom — the stock migration can only be written in a line.
        offPeakTaskId: parsed.data.offPeakTaskId ?? row.off_peak_task_id ?? undefined,
        titleOverridden: row.title_overridden === 1,
        // A title column encrypted with the titles guard is the source when meta_json was not sealed.
        ...(isSealedStorageValue(row.title) ? { title: openedTitle(row) } : {}),
      };
    }
    logger.warn(
      undefined,
      `to read task index meta_json illegal taskId=${row.task_id}`,
      parsed.error.flatten(),
    );
  } catch (error) {
    logger.warn(undefined, `to read task index meta_json failed taskId=${row.task_id}`, error);
  }

  return {
    taskId: row.task_id,
    traceId: `orvlet-${row.task_id}`,
    title: openedTitle(row),
    titleOverridden: row.title_overridden === 1,
    workspacePath: row.workspace_path,
    workspaceIdentity,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    mode: row.mode as OrvletTaskMeta["mode"],
    model: row.model ?? undefined,
    provider: row.provider === ORVLET_AGENT_PROVIDER ? ORVLET_AGENT_PROVIDER : undefined,
    migrationSource: (row.migration_source as OrvletTaskMeta["migrationSource"]) ?? undefined,
    forkedFromTaskId: row.forked_from_task_id ?? undefined,
    cronAutomationId: row.cron_automation_id ?? undefined,
    offPeakTaskId: row.off_peak_task_id ?? undefined,
    unreadAt: row.unread_at ?? undefined,
    readRevision: formatTaskReadRevision(row.read_revision ?? 0),
    lastUserMessageAt: row.last_user_message_at ?? undefined,
    completedAt: 0,
    status: (row.task_status as OrvletTaskMeta["status"]) ?? undefined,
  };
}

function lockedRowToMeta(row: TaskIndexRow, workspaceIdentity: string | undefined): OrvletTaskMeta {
  return {
    taskId: row.task_id,
    traceId: `orvlet-${row.task_id}`,
    title: ENCRYPTED_TASK_TITLE,
    titleOverridden: row.title_overridden === 1,
    workspacePath: row.workspace_path,
    workspaceIdentity,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    mode: row.mode as OrvletTaskMeta["mode"],
    model: row.model ?? undefined,
    provider: row.provider === ORVLET_AGENT_PROVIDER ? ORVLET_AGENT_PROVIDER : undefined,
    unreadAt: row.unread_at ?? undefined,
    readRevision: formatTaskReadRevision(row.read_revision ?? 0),
    lastUserMessageAt: row.last_user_message_at ?? undefined,
    completedAt: 0,
    status: (row.task_status as OrvletTaskMeta["status"]) ?? undefined,
  };
}

/** The sequence meta to meta_json. cron Identity is meta Writing together (one source) and other writeRecord projected to cron_automation_id The index. */
function serializeMetaJson(meta: OrvletTaskMeta): string {
  // The receipt revision lives in its own column and is never read back from meta_json.
  return JSON.stringify({ ...meta, readRevision: undefined, lastUserMessageAt: undefined });
}

function normalizeLimit(limit: number | undefined): number | null {
  return typeof limit === "number" && Number.isFinite(limit) && limit > 0
    ? Math.floor(limit)
    : null;
}

function normalizeWorkspaceKeys(
  scopes: Array<{ workspacePath: string; workspaceIdentity?: string }>,
): string[] {
  return [
    ...new Set(scopes.map((scope) => workspaceKey(scope)).filter((key) => key.trim().length > 0)),
  ].sort((left, right) => left.localeCompare(right));
}

function normalizeWorkspaceBootstrapScopes(
  scopes: Array<{
    workspacePath: string;
    workspaceIdentity?: string;
    workspacePurpose?: import("@orvlet/shared").WorkspacePurpose;
  }>,
): WorkspaceBootstrapScope[] {
  const seen = new Set<string>();
  const result: WorkspaceBootstrapScope[] = [];
  for (const scope of scopes) {
    if (scope.workspacePurpose === "conversation") {
      // Dialogue backing workspace Only cwd, Not a project; the migration period cannot generate the same name project groupings for it.
      continue;
    }
    const key = workspaceKey(scope);
    if (!key.trim() || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({
      workspaceKey: key,
      workspacePath: scope.workspacePath,
      workspaceIdentity: scope.workspaceIdentity,
    });
  }
  return result;
}

function normalizeSearchSnippetText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, TASK_SEARCH_SNIPPET_MAX_CHARS);
}

// Global Session Search (TaskSearchDialog) I expect to return a few pieces to the original text to make a summary show.
// With the matching point to the center of the window, go to the closest of the window 4 The article;
// All of them are untold ( title Returning a whole section of the summary, to avoid the emptiness below.
function buildSearchSnippets(searchableText: string, search: string | null): string[] {
  if (!search || !searchableText.trim()) {
    return [];
  }

  const normalizedText = searchableText.toLocaleLowerCase();
  const snippets: string[] = [];
  const snippetRanges: Array<{ start: number; end: number }> = [];
  // specs/session-search.md: windows around the whole query first, then around each word, because a
  // full-text match only requires every word to occur somewhere in the text.
  const needles = [search, ...extractTaskSearchWords(search)]
    .map((needle) => needle.toLocaleLowerCase())
    .filter((needle, index, all) => needle.length > 0 && all.indexOf(needle) === index);

  for (const normalizedSearch of needles) {
    let searchStart = 0;
    while (snippets.length < TASK_SEARCH_SNIPPET_LIMIT && searchStart < normalizedText.length) {
      const matchIndex = normalizedText.indexOf(normalizedSearch, searchStart);
      if (matchIndex < 0) {
        break;
      }

      const start = Math.max(0, matchIndex - TASK_SEARCH_SNIPPET_PREFIX_RADIUS);
      const end = Math.min(
        searchableText.length,
        matchIndex + normalizedSearch.length + TASK_SEARCH_SNIPPET_SUFFIX_RADIUS,
      );
      const prefix = start > 0 ? "..." : "";
      const suffix = end < searchableText.length ? "..." : "";
      const snippet = normalizeSearchSnippetText(
        `${prefix}${searchableText.slice(start, end)}${suffix}`,
      );
      const overlapsExistingSnippet = snippetRanges.some(
        (range) => Math.min(range.end, end) - Math.max(range.start, start) > 0,
      );
      // Nearby occurrences produce overlapping windows; keep only the first of them.
      if (snippet && !overlapsExistingSnippet) {
        snippets.push(snippet);
        snippetRanges.push({ start, end });
      }
      searchStart = matchIndex + normalizedSearch.length;
    }
  }

  if (snippets.length === 0) {
    // title In the fate but the original text is not in the fate, still give a whole piece of summary to the bottom, avoiding the emptiness below the title.
    const fallbackSnippet = normalizeSearchSnippetText(searchableText);
    return fallbackSnippet ? [fallbackSnippet] : [];
  }

  return snippets;
}

const TASK_LIST_COLUMNS = [
  "workspace_key",
  "workspace_path",
  "workspace_identity",
  "task_id",
  "title",
  "task_status",
  "provider",
  "mode",
  "model",
  "migration_source",
  "forked_from_task_id",
  "cron_automation_id",
  "off_peak_task_id",
  "created_at",
  "updated_at",
  "unread_at",
  "read_revision",
  "last_user_message_at",
  "pinned",
  "archived",
  "deleted",
  "title_overridden",
  "searchable_text",
  "sealed_text",
  "meta_json",
] as const;

/** The full-text query joins tasks_search_fts, which also has title/searchable_text columns. */
function qualifyTaskColumnFilter(filter: string): string {
  return filter.replace(
    /\b(deleted|workspace_key|provider|pinned|archived|task_id)\b/gu,
    (column, _name, offset: number, whole: string) =>
      whole[offset - 1] === "." ? column : `tasks.${column}`,
  );
}

export interface TaskSessionSearchItem {
  taskId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  snippets: string[];
  workspaceIdentity?: string;
}

export interface TaskSessionSearchResult {
  match: "fulltext" | "substring" | "semantic" | "hybrid" | "none";
  total: number;
  items: TaskSessionSearchItem[];
}

export type SessionSearchEmbeddingPort = (request: {
  texts: readonly string[];
  signal?: AbortSignal;
}) => Promise<OrvletEmbedTextsResponse>;

interface SessionEmbeddingDbRow extends TaskIndexRow {
  encoder_identity: string;
  embedding_payload: string | Uint8Array;
}

interface SessionSemanticCandidate {
  row: TaskIndexRow;
  similarity: number;
}

function compareSessionSemanticCandidates(
  left: SessionSemanticCandidate,
  right: SessionSemanticCandidate,
): number {
  return (
    right.similarity - left.similarity ||
    right.row.updated_at - left.row.updated_at ||
    right.row.created_at - left.row.created_at ||
    right.row.task_id.localeCompare(left.row.task_id)
  );
}

/** Retains the best N candidates while keeping the worst retained candidate at the heap root. */
function retainTopSessionSemanticCandidate(
  heap: SessionSemanticCandidate[],
  candidate: SessionSemanticCandidate,
  maximum: number,
): void {
  if (maximum <= 0) return;
  if (heap.length < maximum) {
    heap.push(candidate);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compareSessionSemanticCandidates(heap[parent]!, heap[index]!) > 0) break;
      [heap[parent], heap[index]] = [heap[index]!, heap[parent]!];
      index = parent;
    }
    return;
  }
  if (compareSessionSemanticCandidates(candidate, heap[0]!) >= 0) return;
  heap[0] = candidate;
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const worseChild =
      right < heap.length && compareSessionSemanticCandidates(heap[left]!, heap[right]!) < 0
        ? right
        : left;
    if (compareSessionSemanticCandidates(heap[index]!, heap[worseChild]!) > 0) break;
    [heap[index], heap[worseChild]] = [heap[worseChild]!, heap[index]!];
    index = worseChild;
  }
}

/** Number of sorted page candidates that rank ahead of one semantic candidate. */
function countSessionSemanticCandidatesBefore(
  sorted: readonly SessionSemanticCandidate[],
  candidate: SessionSemanticCandidate,
): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (compareSessionSemanticCandidates(sorted[middle]!, candidate) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The words a branch search needs inside a branch name (lowercase); the whole query when it has no words. */
function branchSearchTerms(search: string): string[] {
  const words = extractTaskSearchWords(search).map((word) => word.toLocaleLowerCase());
  if (words.length > 0) return words;
  const whole = search.trim().toLocaleLowerCase();
  return whole ? [whole] : [];
}

/** Specs/session-search.md, "Search by branch": every term occurs in the branch name, case-insensitively. */
function branchMatchesTerms(branch: string | undefined, terms: readonly string[]): branch is string {
  if (!branch || terms.length === 0) return false;
  const lower = branch.toLocaleLowerCase();
  return terms.every((term) => lower.includes(term));
}

function escapeLikeTerm(term: string): string {
  return term.replace(/[\\%_]/gu, (character) => `\\${character}`);
}

/** The snippets of a search hit: the branch line first when the branch matched, then the text windows. */
function searchSnippetsFor(row: TaskIndexRow, meta: OrvletTaskMeta, search: string | null): string[] {
  const snippets = buildSearchSnippets(rowSearchableText(row), search);
  const lead: string[] = [];
  const reference = search ? parsePullRequestReference(search) : undefined;
  for (const link of reference ? (meta.pullRequests ?? []).filter((candidate) => pullRequestLinkMatches(candidate, reference)) : []) {
    lead.push(`Pull request: ${formatPullRequestLink(link)}`);
  }
  if (search && branchMatchesTerms(meta.gitBranch, branchSearchTerms(search))) lead.push(`Branch: ${meta.gitBranch}`);
  return lead.length > 0 ? [...lead, ...snippets].slice(0, TASK_SEARCH_SNIPPET_LIMIT) : snippets;
}

function taskSessionSearchItem(row: TaskIndexRow, query: string): TaskSessionSearchItem {
  const meta = rowToMeta(row);
  return {
    taskId: row.task_id,
    title: meta.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archived: row.archived === 1,
    snippets: searchSnippetsFor(row, meta, query),
    ...(meta.workspaceIdentity ? { workspaceIdentity: meta.workspaceIdentity } : {}),
  };
}

function rowToTaskListItem(row: TaskIndexRow, search: string | null): OrvletTaskListItem {
  const meta = rowToMeta(row);
  const snippets = searchSnippetsFor(row, meta, search);
  if (snippets.length === 0) {
    return meta;
  }
  return { ...meta, searchSnippet: snippets[0], searchSnippets: snippets };
}

function isTaskGroupColor(value: string): value is OrvletTaskGroupColor {
  return (
    value === "gray" ||
    value === "red" ||
    value === "orange" ||
    value === "yellow" ||
    value === "green" ||
    value === "blue" ||
    value === "purple"
  );
}

function rowToTaskGroup(row: TaskGroupRow): OrvletTaskGroup {
  return {
    id: row.group_id,
    title: row.title,
    color: isTaskGroupColor(row.color) ? row.color : DEFAULT_TASK_GROUP_COLOR,
    ...(row.description ? { description: row.description } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function taskNodeKey(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}): string {
  return `${workspaceKey(params)}\u0000${params.taskId}`;
}

function taskOrderNodeKey(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}): string {
  // task_group_view_node_orders.node_key cannot be used "\u0000" separated by;
  // node:sqlite read TEXT Time will be cut NUL behind it taskId, causes grouped View order is not matched after the query is written.
  return JSON.stringify([workspaceKey(params), params.taskId]);
}

function groupedTopNodeOrderRef(node: OrvletGroupedTaskViewNode): {
  nodeType: "group" | "task";
  nodeKey: string;
  mapKey: string;
} {
  if (node.type === "group") {
    return {
      nodeType: "group",
      nodeKey: node.group.id,
      mapKey: `group:${node.group.id}`,
    };
  }
  const nodeKey = taskOrderNodeKey(node.task);
  return {
    nodeType: "task",
    nodeKey,
    mapKey: `task:${nodeKey}`,
  };
}

function compareGroupedNodes(
  left: OrvletGroupedTaskViewNode,
  right: OrvletGroupedTaskViewNode,
): number {
  const leftOrder = left.sortOrder ?? 0;
  const rightOrder = right.sortOrder ?? 0;
  if (leftOrder !== rightOrder) {
    return leftOrder - rightOrder;
  }
  return groupedTopNodeOrderRef(left).mapKey.localeCompare(groupedTopNodeOrderRef(right).mapKey);
}

function compareCronGroupTasks(left: OrvletTaskListItem, right: OrvletTaskListItem): number {
  // cron System grouping is fixed in time re-order: the latest timely task results are always displayed in the front,
  // Not participating in user manual rankings ( sort_order), New session At arrival, they are naturally ranged to the top of the group.
  if (right.createdAt !== left.createdAt) {
    return right.createdAt - left.createdAt;
  }
  return taskNodeKey(right).localeCompare(taskNodeKey(left));
}

function compareGroupTasks(
  left: OrvletTaskListItem,
  right: OrvletTaskListItem,
  memberByTaskKey: Map<string, TaskGroupMemberRow>,
): number {
  const leftMember = memberByTaskKey.get(taskNodeKey(left));
  const rightMember = memberByTaskKey.get(taskNodeKey(right));
  const leftOrder = leftMember?.sort_order ?? 0;
  const rightOrder = rightMember?.sort_order ?? 0;
  if (leftOrder !== rightOrder) {
    return leftOrder - rightOrder;
  }
  return taskNodeKey(left).localeCompare(taskNodeKey(right));
}

/** The Scheduled collection is maintained by automations; users cannot rename, delete or refill it. */
function assertUserEditableTaskGroup(groupId: string): void {
  if (groupId === CRON_DEFAULT_GROUP_ID) {
    throw new Error("The Scheduled collection is read-only");
  }
}

export class TaskIndexRepo {
  private readonly writeBatcher: SqliteWriteBatcher;

  constructor(
    private readonly startupDbPath?: string,
    private readonly startupBusyTimeoutMs = 5000,
    batcherOptions?: SqliteWriteBatcherOptions,
  ) {
    this.writeBatcher = new SqliteWriteBatcher(() => this.db, batcherOptions);
  }
  private db: DatabaseSyncInstance | null = null;
  private dbPath: string | null = null;
  private initializePromise: Promise<void> | null = null;
  private readonly writeChains = new Map<string, Promise<void>>();

  async ensureReady(): Promise<void> {
    const path = this.startupDbPath ?? getTasksIndexDatabasePath();
    if (this.dbPath && this.dbPath !== path) {
      this.close();
    }
    if (!this.initializePromise) {
      this.initializePromise = this.initialize(path).catch((error) => {
        // Release failed connection; Repair after migration may have been partially submitted, re-examination remains to go to originality and initialization.
        this.close();
        throw error;
      });
    }
    await this.initializePromise;
    // In encrypted mode the Host loads the key before the first sealed read or write.
    await hostStorageKeyGate();
  }

  /** Flushes any queued burst writes into SQLite and resolves once committed. */
  async flush(): Promise<void> {
    await this.writeBatcher.flush();
  }

  /** Read-only metrics from the bounded SQLite write-batcher. */
  getWriteBatcherStats(): SqliteWriteBatcherStats {
    return this.writeBatcher.getStats();
  }

  private async ensureReadyForRead(): Promise<void> {
    await this.ensureReady();
    await this.writeBatcher.flush();
  }

  private shouldFlushMetaImmediately(meta: {
    status?: OrvletTaskMeta["status"];
    pendingInteraction?: OrvletTaskMeta["pendingInteraction"] | null;
    lastError?: OrvletTaskMeta["lastError"] | null;
  }): boolean {
    if (meta.status === "completed" || meta.status === "error" || meta.status === "stopped") {
      return true;
    }
    if (meta.pendingInteraction != null) return true;
    if (meta.lastError != null) return true;
    return false;
  }

  close(options?: { throwOnError?: boolean }): void {
    let closeError: unknown;
    try {
      this.writeBatcher.flushSync();
    } catch (error) {
      closeError = error;
    }
    try {
      this.db?.close();
    } catch (error) {
      closeError ??= error;
      // ignore close errors
    }
    this.db = null;
    this.dbPath = null;
    this.initializePromise = null;
    this.writeChains.clear();
    if (options?.throwOnError && closeError) throw closeError;
  }

  private async initialize(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    if (!this.db) {
      this.db = new DatabaseSync(path);
      this.dbPath = path;
      // many windows Host shared tasks-index; Writing and first schema Upgrading should be waiting shortly, not immediately SQLITE_BUSY.
      this.db.exec(`PRAGMA busy_timeout = ${this.startupBusyTimeoutMs}`);
      this.db.exec("PRAGMA foreign_keys = ON");
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
      // A deleted task's text is cleared from its tombstone; freed space is zeroed so no copy
      // remains in the file (specs/task-history-deletion.md).
      this.db.exec("PRAGMA secure_delete = ON");
    }
    // Worker The original preparation of the route has been completed, and the business connection is no longer repeated the full table repair.
    if (isTasksStoragePrepared(path, this.db)) return;
    if (!isTasksStorageMigrated(path, this.db)) runTasksDatabaseMigrations(this.db);
    // The retired idle-time feature used to backfill markers and "Idle-time tasks" memberships on every open.
    // Existing rows are read as they are; nothing adds new idle-time memberships (specs/sidebar-organization.md).
    this.cleanupDeletedTaskGroupingReferences();
  }

  private deleteTaskGroupingReferencesReady(workspaceKeyValue: string, taskId: string): void {
    const database = this.getDatabase();
    deleteTaskAnnotations(database, workspaceKeyValue, taskId);
    deleteTaskProviderAccounts(database, workspaceKeyValue, taskId);
    database
      .prepare(
        `DELETE FROM task_group_members
        WHERE workspace_key = ? AND task_id = ?`,
      )
      .run(workspaceKeyValue, taskId);
    database
      .prepare(
        `DELETE FROM task_group_view_node_orders
        WHERE node_type = 'task' AND (node_key = ? OR node_key = ?)`,
      )
      .run(JSON.stringify([workspaceKeyValue, taskId]), workspaceKeyValue);
  }

  private cleanupDeletedTaskGroupingReferences(): void {
    const database = this.getDatabase();
    const rows = database
      .prepare(
        `SELECT workspace_key, task_id
        FROM tasks
        WHERE deleted = 1`,
      )
      .all() as Array<{ workspace_key: string; task_id: string }>;
    if (rows.length === 0) {
      return;
    }

    database.exec("BEGIN IMMEDIATE");
    try {
      // Old version removed task Only time to write tasks.deleted, membership/The top order will remain
      // sessions-index Historical summary is re-projected; initialized time-to-date and so-called dirty references that have already fallen down.
      for (const row of rows) {
        this.deleteTaskGroupingReferencesReady(row.workspace_key, row.task_id);
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  private getDatabase(): DatabaseSyncInstance {
    if (!this.db) {
      throw new Error("task index sqlite Not initiated yet");
    }
    return this.db;
  }

  private writeKey(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): string {
    return `${workspaceKey(params)}\u0000${params.taskId}`;
  }

  private enqueueWrite<T>(
    params: { workspacePath: string; workspaceIdentity?: string; taskId: string },
    operation: () => Promise<T> | T,
  ): Promise<T> {
    const key = this.writeKey(params);
    const previous = this.writeChains.get(key) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(async () => {
      await this.writeBatcher.flush();
      return operation();
    });
    const completion = result.then(
      () => undefined,
      () => undefined,
    );
    this.writeChains.set(key, completion);
    void completion.finally(() => {
      if (this.writeChains.get(key) === completion) {
        this.writeChains.delete(key);
      }
    });
    return result;
  }

  private enqueueBatchedWrite<T>(operation: () => T, immediate: boolean): Promise<T> {
    return this.writeBatcher.enqueue(operation, { immediate });
  }

  private getTaskRow(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): TaskIndexRow | null {
    const row = this.getDatabase()
      .prepare(
        `SELECT
          workspace_key,
          workspace_path,
          workspace_identity,
          task_id,
          title,
          task_status,
          provider,
          mode,
          model,
          migration_source,
          forked_from_task_id,
          cron_automation_id,
          off_peak_task_id,
          created_at,
          updated_at,
          unread_at,
          last_unread_at,
          read_revision,
          last_user_message_at,
          pinned,
          archived,
          deleted,
          title_overridden,
          searchable_text,
          sealed_text,
          meta_json
        FROM tasks
        WHERE workspace_key = ? AND task_id = ?`,
      )
      .get(workspaceKey(params), params.taskId) as TaskIndexRow | undefined;
    return row ?? null;
  }

  private getNextGroupedTopSortOrder(): number {
    const row = this.getDatabase()
      .prepare(
        `SELECT MIN(sort_order) AS min_sort_order
        FROM task_group_view_node_orders`,
      )
      .get() as { min_sort_order: number | null } | undefined;
    return (row?.min_sort_order ?? GROUPED_TASK_ORDER_STEP * 2) - GROUPED_TASK_ORDER_STEP;
  }

  private upsertGroupedTopOrder(params: {
    nodeType: "group" | "task";
    nodeKey: string;
    sortOrder: number;
    now: number;
  }): void {
    this.getDatabase()
      .prepare(
        `INSERT INTO task_group_view_node_orders (
          node_type,
          node_key,
          sort_order,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(node_type, node_key) DO UPDATE SET
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at`,
      )
      .run(params.nodeType, params.nodeKey, params.sortOrder, params.now, params.now);
  }

  private normalizeGroupedTopNodeOrders(
    nodes: OrvletGroupedTaskViewNode[],
    orderByNodeKey: Map<string, TaskGroupViewNodeOrderRow>,
  ): void {
    const missingNodes = nodes
      .filter((node) => !orderByNodeKey.has(groupedTopNodeOrderRef(node).mapKey))
      .sort((left, right) => {
        const leftCreated = left.type === "group" ? left.group.createdAt : left.task.createdAt;
        const rightCreated = right.type === "group" ? right.group.createdAt : right.task.createdAt;
        if (rightCreated !== leftCreated) {
          return rightCreated - leftCreated;
        }
        return groupedTopNodeOrderRef(left).mapKey.localeCompare(
          groupedTopNodeOrderRef(right).mapKey,
        );
      });
    if (missingNodes.length === 0) {
      return;
    }
    const row = this.getDatabase()
      .prepare(
        `SELECT MAX(sort_order) AS max_sort_order
        FROM task_group_view_node_orders`,
      )
      .get() as { max_sort_order: number | null } | undefined;
    let nextSortOrder = row?.max_sort_order ?? 0;
    const now = Date.now();
    const insertOrder = this.getDatabase().prepare(
      `INSERT INTO task_group_view_node_orders (
        node_type,
        node_key,
        sort_order,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?)`,
    );
    this.getDatabase().exec("BEGIN IMMEDIATE");
    try {
      for (const node of missingNodes) {
        nextSortOrder += GROUPED_TASK_ORDER_STEP;
        const ref = groupedTopNodeOrderRef(node);
        insertOrder.run(ref.nodeType, ref.nodeKey, nextSortOrder, now, now);
        const rowValue: TaskGroupViewNodeOrderRow = {
          node_type: ref.nodeType,
          node_key: ref.nodeKey,
          sort_order: nextSortOrder,
          created_at: now,
          updated_at: now,
        };
        orderByNodeKey.set(ref.mapKey, rowValue);
        node.sortOrder = nextSortOrder;
      }
      this.getDatabase().exec("COMMIT");
    } catch (error) {
      this.getDatabase().exec("ROLLBACK");
      throw error;
    }
  }

  private normalizeGroupMemberOrders(
    groupId: string,
    tasks: OrvletTaskListItem[],
    memberByTaskKey: Map<string, TaskGroupMemberRow>,
  ): void {
    const missingTasks = tasks
      .filter((task) => {
        const member = memberByTaskKey.get(taskNodeKey(task));
        return Boolean(member) && member?.sort_order === null;
      })
      .sort((left, right) => {
        const leftMember = memberByTaskKey.get(taskNodeKey(left));
        const rightMember = memberByTaskKey.get(taskNodeKey(right));
        const leftAdded = leftMember?.added_at ?? left.createdAt;
        const rightAdded = rightMember?.added_at ?? right.createdAt;
        if (rightAdded !== leftAdded) {
          return rightAdded - leftAdded;
        }
        return taskNodeKey(left).localeCompare(taskNodeKey(right));
      });
    if (missingTasks.length === 0) {
      return;
    }
    const row = this.getDatabase()
      .prepare(
        `SELECT MAX(sort_order) AS max_sort_order
        FROM task_group_members
        WHERE group_id = ?`,
      )
      .get(groupId) as { max_sort_order: number | null } | undefined;
    let nextSortOrder = row?.max_sort_order ?? 0;
    const now = Date.now();
    const updateMemberOrder = this.getDatabase().prepare(
      `UPDATE task_group_members
      SET sort_order = ?, updated_at = ?
      WHERE workspace_key = ? AND task_id = ?`,
    );
    this.getDatabase().exec("BEGIN IMMEDIATE");
    try {
      for (const task of missingTasks) {
        const memberKey = taskNodeKey(task);
        const member = memberByTaskKey.get(memberKey);
        if (!member) {
          continue;
        }
        nextSortOrder += GROUPED_TASK_ORDER_STEP;
        updateMemberOrder.run(nextSortOrder, now, member.workspace_key, member.task_id);
        member.sort_order = nextSortOrder;
        member.updated_at = now;
      }
      this.getDatabase().exec("COMMIT");
    } catch (error) {
      this.getDatabase().exec("ROLLBACK");
      throw error;
    }
  }

  async hasGroupedWorkspaceBootstrapRun(): Promise<boolean> {
    await this.ensureReadyForRead();
    return this.hasGroupedWorkspaceBootstrapRunSync();
  }

  async archiveStaleTasks(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    olderThanDays: number;
    provider?: OrvletProvider;
  }): Promise<OrvletTaskMeta[]> {
    await this.ensureReadyForRead();
    const normalizedDays = Math.max(1, Math.floor(params.olderThanDays));
    const cutoff = Date.now() - normalizedDays * 24 * 60 * 60 * 1000;
    const where = [
      "workspace_key = ?",
      "deleted = 0",
      "archived = 0",
      "pinned = 0",
      "unread_at IS NULL",
      "updated_at < ?",
      "task_status IN ('completed', 'stopped')",
    ];
    const args: Array<string | number> = [workspaceKey(params), cutoff];
    if (params.provider) {
      appendOrvletAgentIndexedProviderFilter(where, args, params.provider);
    }
    const rows = this.getDatabase()
      .prepare(
        `SELECT
          workspace_key,
          workspace_path,
          workspace_identity,
          task_id,
          title,
          task_status,
          provider,
          mode,
          model,
          migration_source,
          forked_from_task_id,
          cron_automation_id,
          off_peak_task_id,
          created_at,
          updated_at,
          unread_at,
          last_unread_at,
          read_revision,
          last_user_message_at,
          pinned,
          archived,
          deleted,
          title_overridden,
          searchable_text,
          sealed_text,
          meta_json
        FROM tasks
        WHERE ${where.join(" AND ")}
        ORDER BY updated_at DESC, created_at DESC, task_id DESC`,
      )
      .all(...args) as unknown as TaskIndexRow[];
    if (rows.length === 0) {
      return [];
    }

    const archiveTask = this.getDatabase().prepare(
      `UPDATE tasks
      SET archived = 1
      WHERE workspace_key = ? AND task_id = ?`,
    );
    this.getDatabase().exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        archiveTask.run(row.workspace_key, row.task_id);
      }
      this.getDatabase().exec("COMMIT");
    } catch (error) {
      this.getDatabase().exec("ROLLBACK");
      throw error;
    }
    return rows.map(rowToMeta);
  }

  private hasGroupedWorkspaceBootstrapRunSync(): boolean {
    const row = this.getDatabase()
      .prepare(
        `SELECT 1 AS found
        FROM task_group_workspace_bootstraps
        LIMIT 1`,
      )
      .get() as { found: number } | undefined;
    return Boolean(row);
  }

  /**
   * The grouped view used to create one "project mirror" collection per workspace the first time it loaded.
   * Projects are now the primary sidebar tree, so the bootstrap only records its once-marker; existing mirror
   * collections stay as ordinary collections until the user removes them (specs/sidebar-organization.md).
   */
  private bootstrapWorkspaceGroupsForActiveTasks(params: {
    scopes: WorkspaceBootstrapScope[];
  }): void {
    if (params.scopes.length === 0 || this.hasGroupedWorkspaceBootstrapRunSync()) {
      return;
    }
    const now = Date.now();
    this.getDatabase()
      .prepare(
        `INSERT INTO task_group_workspace_bootstraps (
          workspace_key,
          group_id,
          created_at,
          updated_at
        ) VALUES (?, NULL, ?, ?)
        ON CONFLICT(workspace_key) DO UPDATE SET
          updated_at = excluded.updated_at`,
      )
      .run(GROUPED_WORKSPACE_BOOTSTRAP_ONCE_KEY, now, now);
  }

  private writeRecord(record: TaskIndexWriteRecord): OrvletTaskMeta {
    // searchable_text by undefined stated"Do Not Existing Value". Read once row Get the current value,
    // otherwise ON CONFLICT when excluded.searchable_text It will be given to a empty string, and the indexed original text will be empty.
    const existing =
      record.searchableText === undefined
        ? this.getTaskRow({
            workspacePath: record.meta.workspacePath,
            workspaceIdentity: record.meta.workspaceIdentity,
            taskId: record.meta.taskId,
          })
        : null;
    const searchableText =
      record.searchableText !== undefined
        ? record.searchableText.slice(0, TASK_SEARCH_TEXT_MAX_CHARS)
        : existing
          ? rowSearchableText(existing)
          : "";
    // specs/encrypted-storage.md: in encrypted mode the FTS-indexed column stays empty and the
    // text, the metadata and (when chosen) the title are stored sealed.
    const database = this.getDatabase();
    // A write without a branch (a detached HEAD, a snapshot of a non-Git folder, a metadata patch)
    // keeps the branch the task last worked on (specs/session-search.md, "Search by branch").
    let metaToStore = record.meta;
    if (record.meta.gitBranch === undefined || record.meta.pullRequests === undefined || record.meta.origin === undefined) {
      const prior = existing ?? this.getTaskRow(record.meta);
      const priorMeta = prior ? rowToMeta(prior) : undefined;
      metaToStore = {
        ...record.meta,
        ...(record.meta.gitBranch === undefined && priorMeta?.gitBranch ? { gitBranch: priorMeta.gitBranch } : {}),
        ...(record.meta.pullRequests === undefined && priorMeta?.pullRequests ? { pullRequests: priorMeta.pullRequests } : {}),
        // specs/composer-resume-session.md: a live snapshot from an older agent without an origin
        // must not erase the CLI mark already stored in the task index.
        ...(record.meta.origin === undefined && priorMeta?.origin ? { origin: priorMeta.origin } : {}),
      };
    }
    const contentSealed = readTaskStorageGuard(database).mode === "encrypted";
    const storedSearchableText = contentSealed ? "" : searchableText;
    const storedSealedText =
      contentSealed && searchableText
        ? sealTaskValue(database, record.meta.taskId, "sealed_text", searchableText)
        : null;
    this.getDatabase()
      .prepare(
        `INSERT INTO tasks (
          workspace_key,
          workspace_path,
          workspace_identity,
          task_id,
          title,
          task_status,
          provider,
          mode,
          model,
          migration_source,
          forked_from_task_id,
          cron_automation_id,
          off_peak_task_id,
          created_at,
          updated_at,
          unread_at,
          last_unread_at,
          pinned,
          archived,
          deleted,
          title_overridden,
          searchable_text,
          sealed_text,
          meta_json
        ) VALUES (
          @workspace_key,
          @workspace_path,
          @workspace_identity,
          @task_id,
          @title,
          @task_status,
          @provider,
          @mode,
          @model,
          @migration_source,
          @forked_from_task_id,
          @cron_automation_id,
          @off_peak_task_id,
          @created_at,
          @updated_at,
          @unread_at,
          @last_unread_at,
          @pinned,
          @archived,
          @deleted,
          @title_overridden,
          @searchable_text,
          @sealed_text,
          @meta_json
        )
        ON CONFLICT(workspace_key, task_id) DO UPDATE SET
          workspace_path = excluded.workspace_path,
          workspace_identity = excluded.workspace_identity,
          title = excluded.title,
          task_status = excluded.task_status,
          provider = excluded.provider,
          mode = excluded.mode,
          model = excluded.model,
          migration_source = excluded.migration_source,
          forked_from_task_id = excluded.forked_from_task_id,
          cron_automation_id = excluded.cron_automation_id,
          off_peak_task_id = excluded.off_peak_task_id,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          unread_at = CASE
            WHEN @write_unread_at = 1 THEN excluded.unread_at
            ELSE tasks.unread_at
          END,
          read_revision = tasks.read_revision + CASE
            WHEN @write_unread_at = 1 AND excluded.unread_at IS NOT tasks.unread_at THEN 1
            ELSE 0
          END,
          last_unread_at = MAX(
            tasks.last_unread_at,
            COALESCE(tasks.unread_at, 0),
            CASE WHEN @write_unread_at = 1 THEN excluded.last_unread_at ELSE 0 END
          ),
          pinned = excluded.pinned,
          archived = excluded.archived,
          deleted = excluded.deleted,
          title_overridden = excluded.title_overridden,
          searchable_text = excluded.searchable_text,
          sealed_text = excluded.sealed_text,
          meta_json = excluded.meta_json`,
      )
      .run({
        workspace_key: workspaceKey(record.meta),
        workspace_path: record.meta.workspacePath,
        workspace_identity: record.meta.workspaceIdentity ?? null,
        task_id: record.meta.taskId,
        title: sealTaskValue(database, record.meta.taskId, "title", record.meta.title),
        task_status: record.meta.status ?? null,
        provider: record.meta.provider ?? null,
        mode: record.meta.mode,
        model: record.meta.model ?? null,
        migration_source: record.meta.migrationSource ?? null,
        forked_from_task_id: record.meta.forkedFromTaskId ?? null,
        // cron automation Identity from meta The index ( meta_json I also have one, see serializeMetaJson).
        cron_automation_id: record.meta.cronAutomationId ?? null,
        // off-peak Identity of the same project.
        off_peak_task_id: record.meta.offPeakTaskId ?? null,
        created_at: record.meta.createdAt,
        updated_at: record.meta.updatedAt,
        unread_at: record.meta.unreadAt ?? null,
        last_unread_at: record.meta.unreadAt ?? 0,
        write_unread_at: record.writeUnreadAt ? 1 : 0,
        pinned: record.pinned ? 1 : 0,
        archived: record.archived ? 1 : 0,
        deleted: record.deleted ? 1 : 0,
        title_overridden: record.titleOverridden ? 1 : 0,
        searchable_text: storedSearchableText,
        sealed_text: storedSealedText,
        meta_json: sealTaskValue(
          database,
          record.meta.taskId,
          "meta_json",
          serializeMetaJson(metaToStore),
        ),
      });
    const persisted = this.getTaskRow(record.meta);
    if (!persisted) {
      throw new Error(`task index Lack of writing task: ${record.meta.taskId}`);
    }
    return rowToMeta(persisted);
  }

  async syncTaskMeta(params: {
    meta: OrvletTaskMeta;
    pinned?: boolean;
    archived?: boolean;
    deleted?: boolean;
    titleOverridden?: boolean;
    // Callers can from snapshot.messages Calculate the original text, enter and synchronize the update searchable_text.
    // Not to be retained sqlite already existing searchable_text (in writeRecord to the bottom).
    searchableText?: string;
  }): Promise<OrvletTaskMeta> {
    const result = await this.syncTaskMetaWithGroupedAdmission(params, false);
    return result.meta;
  }

  /** first open root task Atoms are submitted task row and grouped The top order. */
  async syncTaskMetaAtGroupedTop(params: {
    meta: OrvletTaskMeta;
    pinned?: boolean;
    archived?: boolean;
    deleted?: boolean;
    titleOverridden?: boolean;
    searchableText?: string;
  }): Promise<{ meta: OrvletTaskMeta; initializedGroupedOrder: boolean }> {
    return this.syncTaskMetaWithGroupedAdmission(params, true);
  }

  private async syncTaskMetaWithGroupedAdmission(
    params: {
      meta: OrvletTaskMeta;
      pinned?: boolean;
      archived?: boolean;
      deleted?: boolean;
      titleOverridden?: boolean;
      searchableText?: string;
    },
    initializeGroupedAtTop: boolean,
  ): Promise<{ meta: OrvletTaskMeta; initializedGroupedOrder: boolean }> {
    await this.ensureReady();
    const execute = () => {
      const database = this.getDatabase();
      if (initializeGroupedAtTop) database.exec("BEGIN IMMEDIATE");
      try {
        const existing = this.getTaskRow(params.meta);
        const existingMeta = existing ? rowToMeta(existing) : null;
        const titleOverridden = params.titleOverridden ?? existing?.title_overridden === 1;
        // snapshot The source updatedAt is runtime sessionStore in"The Last Structure Change"The time,
        // Not necessarily included session.titleUpdated / turn.completed These events are triggered Date.now() The increase.
        // If used directly here params.meta.updatedAt Covered, it will just go applyAgentPatch Updated time to return the old value
        // Show New Session First prompt Then it is pressed back to the bottom of the list sqlite It is worth it max, Guaranteed that the single point does not return.
        const updatedAt = Math.max(params.meta.updatedAt, existingMeta?.updatedAt ?? 0);
        const preserveExistingTerminalStatus = shouldPreserveNewerTerminalStatus(
          existingMeta,
          params.meta,
        );
        const meta: OrvletTaskMeta = {
          ...params.meta,
          // agent Only responsible session The main title, the user’s manual name belongs to app Side of task The state.
          // synchronous agent snapshot Keep the covered title while avoiding the background status upgrade to remove the user title.
          title: titleOverridden && existingMeta ? existingMeta.title : params.meta.title,
          titleOverridden,
          // turn.completed writes completed/error status via applyAgentPatch.
          // Later arriving snapshots may contain stale "running" status; preserve terminal status
          // to prevent completed tasks from reverting to "running".
          status: preserveExistingTerminalStatus ? existingMeta?.status : params.meta.status,
          lastError: preserveExistingTerminalStatus
            ? existingMeta?.lastError
            : params.meta.lastError,
          target: Object.prototype.hasOwnProperty.call(params.meta, "target")
            ? params.meta.target
            : existingMeta?.target,
          // Claude Code Upgrade to Reality Orvlet session after that, protocol snapshot
          // I don’t know the source of migration.Sync operating mode fast photo has been retained migrationSource, avoid
          // List filters and follow-up models react to imported tasks as normal Orvlet The task.
          migrationSource: params.meta.migrationSource ?? existingMeta?.migrationSource,
          // The parent is set once when the task is created; run-state snapshots do not carry it.
          parentTaskId: params.meta.parentTaskId ?? existingMeta?.parentTaskId,
          parentWorkspace: params.meta.parentWorkspace ?? existingMeta?.parentWorkspace,
          siblingOrder: params.meta.siblingOrder ?? existingMeta?.siblingOrder,
          // Worker review checkpoints are Host-owned task metadata; runtime snapshots do not carry them.
          workerWorkflow: params.meta.workerWorkflow ?? existingMeta?.workerWorkflow,
          // Initial worker command identity is Host-owned metadata; runtime snapshots do not carry it.
          workerStartReceipt: params.meta.workerStartReceipt ?? existingMeta?.workerStartReceipt,
          // Row 3176 task tags are Host-owned (setTaskTags); runtime snapshots never carry them.
          tags: params.meta.tags ?? existingMeta?.tags,
          // Set only by the archive cascade (updateTaskState); snapshots never carry it.
          archivedWithTaskId: existingMeta?.archivedWithTaskId,
          // Saved while synchronizing run-state snapshot cron automation Identity: Operating protocol snapshot of meta not carrying cron and mark,
          // Not to have the value of the backward will be followed sync The time to cron Identification disappears and leads to icon / The group / Related inquiries fail.
          cronAutomationId: params.meta.cronAutomationId ?? existingMeta?.cronAutomationId,
          // off-peak Identification is the same: the fast picture does not have a mark when preserved the already belonging.
          offPeakTaskId: params.meta.offPeakTaskId ?? existingMeta?.offPeakTaskId,
          updatedAt,
          unreadAt: params.meta.unreadAt ?? existingMeta?.unreadAt,
          // Only updateTaskState writes the done flag; snapshot syncs keep the stored value.
          completedAt: existingMeta?.completedAt || undefined,
        };
        const persistedMeta = this.writeRecord({
          meta,
          pinned: params.pinned ?? existing?.pinned === 1,
          archived: params.archived ?? existing?.archived === 1,
          deleted: params.deleted ?? existing?.deleted === 1,
          titleOverridden,
          searchableText: params.searchableText,
        });
        // cron session first received cronAutomationId Time to fix cron The group.
        // within the meeting CronCreate It has already been task Added cron Not to judge, not to judge !existing, Otherwise, the left list will not be attributed to the timely task group.
        // INSERT OR IGNORE not covering existing membership — the user then pulls it out cron the group will not be automatically pulled back.
        if (meta.cronAutomationId && !existingMeta?.cronAutomationId) {
          this.ensureCronGroupMembership(meta);
        }
        // root draft First submitted task row, Write again sort_order;
        // sessions-index Open between two times task The time, Renderer It will fill the defective nodes to the end.
        const initializedGroupedOrder = initializeGroupedAtTop
          ? this.initializeGroupedTaskAtTopReady(meta)
          : false;
        if (initializeGroupedAtTop) database.exec("COMMIT");
        return { meta: persistedMeta, initializedGroupedOrder };
      } catch (error) {
        if (initializeGroupedAtTop) database.exec("ROLLBACK");
        throw error;
      }
    };
    if (initializeGroupedAtTop) {
      return this.enqueueWrite(params.meta, execute);
    }
    const immediate = this.shouldFlushMetaImmediately(params.meta) || params.deleted === true;
    return this.enqueueBatchedWrite(execute, immediate);
  }

  /**
   * Give one cron session to be fixed cron The system group (see CRON_DEFAULT_GROUP_ID).
   * Tags: group lines, view order, membership relationships INSERT OR IGNORE, Never cover the user’s manually arranged results.
   * Only in session first received cronAutomationId The time by syncTaskMeta Called once.
   */
  private ensureCronGroupMembership(meta: OrvletTaskMeta): void {
    this.ensureSystemGroupMembership(meta, {
      groupId: CRON_DEFAULT_GROUP_ID,
      title: "cron",
      color: "blue",
    });
  }

  private ensureSystemGroupMembership(
    meta: Pick<OrvletTaskMeta, "workspacePath" | "workspaceIdentity" | "taskId">,
    params: { groupId: string; title: string; color: string },
  ): void {
    const database = this.getDatabase();
    const now = Date.now();
    database
      .prepare(
        `INSERT OR IGNORE INTO task_groups (group_id, title, color, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)`,
      )
      .run(params.groupId, params.title, params.color, now, now);
    // Division view order: Not existing until it is inserted ( OR IGNORE), Avoid each new system session All of them disrupted the group order.
    database
      .prepare(
        `INSERT OR IGNORE INTO task_group_view_node_orders (node_type, node_key, sort_order, created_at, updated_at)
        VALUES ('group', ?, ?, ?, ?)`,
      )
      .run(params.groupId, this.getNextGroupedTopSortOrder(), now, now);
    // OR IGNORE: If should task There are already membership relationships (users have been manually grouped) and remain unmoving.
    database
      .prepare(
        `INSERT OR IGNORE INTO task_group_members (
          group_id,
          workspace_key,
          workspace_path,
          workspace_identity,
          task_id,
          sort_order,
          added_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        params.groupId,
        workspaceKey(meta),
        meta.workspacePath,
        meta.workspaceIdentity ?? null,
        meta.taskId,
        now,
        now,
        now,
      );
  }

  /**
   * Only when the index line does not exist, the base line metadata is written; the original status of the product shell that exists (including deleted) is retained.
   *
   * The Distance workspace of V4 Session path may be created later than session creation sessions-index
   * Subscribe to First snapshot It must be completely new tasks-index.sqlite, Not to use the default value
   * covered already pin/archive/unread/Manual title, and not complete with later arriving snapshot Competition is written.
   */
  async seedTaskMetaIfMissing(meta: OrvletTaskMeta): Promise<OrvletTaskMeta> {
    await this.ensureReady();
    return this.enqueueBatchedWrite(() => {
      const existing = this.getTaskRow(meta);
      if (existing) {
        return rowToMeta(existing);
      }
      return this.writeRecord({
        meta,
        pinned: false,
        archived: false,
        deleted: false,
        titleOverridden: meta.titleOverridden ?? false,
      });
    }, this.shouldFlushMetaImmediately(meta));
  }

  async clearTaskUnreadIfMatches(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    expectedUnreadAt: number;
  }): Promise<{ meta: OrvletTaskMeta; cleared: boolean }> {
    await this.ensureReady();
    return this.enqueueWrite(params, () => {
      const database = this.getDatabase();
      database.exec("BEGIN IMMEDIATE");
      try {
        const row = this.getTaskRow(params);
        if (!row || row.deleted === 1) {
          throw new Error(`task index There is no inside task: ${params.taskId}`);
        }
        const current = rowToMeta(row);
        if (current.unreadAt !== params.expectedUnreadAt) {
          database.exec("COMMIT");
          return { meta: current, cleared: false };
        }

        const nextMeta: OrvletTaskMeta = {
          ...current,
          unreadAt: undefined,
        };
        // The phone has read requests may be later than the new terminal has not been read. comparison and writing must hold the same
        // SQLite Write the transaction, otherwise the old click will produce the following unreadAt Unconditionally cleansed.
        const persistedMeta = this.writeRecord({
          meta: nextMeta,
          pinned: row.pinned === 1,
          archived: row.archived === 1,
          deleted: false,
          titleOverridden: row.title_overridden === 1,
          writeUnreadAt: true,
        });
        database.exec("COMMIT");
        return { meta: persistedMeta, cleared: true };
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  /** The task's read/unread receipt (ledger row 1840): first unread result and the revision to send back. */
  async getTaskReadReceipt(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): Promise<TaskReadReceipt> {
    await this.ensureReadyForRead();
    const row = this.getTaskRow(params);
    if (!row || row.deleted === 1) throw new Error(`task index There is no inside task: ${params.taskId}`);
    return taskReadReceiptOf(rowToMeta(row));
  }

  /**
   * Changes the receipt only with the revision the caller saw (ledger row 1840). A different revision
   * changes nothing and returns the current receipt as a conflict. Marking an unread task unread, or a
   * read task read, is accepted and leaves the receipt (and its revision) as it was, so the first unread
   * result keeps its time.
   */
  async setTaskReadReceipt(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    read: boolean;
    revision: string;
  }): Promise<TaskReadReceiptUpdateResult & { meta: OrvletTaskMeta }> {
    await this.ensureReady();
    return this.enqueueWrite(params, () => {
      const database = this.getDatabase();
      database.exec("BEGIN IMMEDIATE");
      try {
        const row = this.getTaskRow(params);
        if (!row || row.deleted === 1) {
          throw new Error(`task index There is no inside task: ${params.taskId}`);
        }
        const current = rowToMeta(row);
        const receipt = taskReadReceiptOf(current);
        if (receipt.revision !== params.revision) {
          database.exec("COMMIT");
          return { status: "conflict" as const, receipt, meta: current };
        }
        const isUnread = typeof current.unreadAt === "number";
        if (params.read === !isUnread) {
          database.exec("COMMIT");
          return { status: "ok" as const, receipt, meta: current };
        }
        const lastUnreadAt = Math.max(row.last_unread_at, row.unread_at ?? 0);
        const persisted = this.writeRecord({
          meta: { ...current, unreadAt: params.read ? undefined : Math.max(Date.now(), lastUnreadAt + 1) },
          pinned: row.pinned === 1,
          archived: row.archived === 1,
          deleted: false,
          titleOverridden: row.title_overridden === 1,
          writeUnreadAt: true,
        });
        database.exec("COMMIT");
        return { status: "ok" as const, receipt: taskReadReceiptOf(persisted), meta: persisted };
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  /**
   * The user sent this task a message of their own (row 3180); only moves forward. A task's first message arrives
   * before its index row exists (persistence is deferred until the first prompt), so a missing row is retried for a
   * short while instead of being dropped.
   */
  async noteUserMessage(params: { workspacePath: string; workspaceIdentity?: string; taskId: string; at: number }): Promise<void> {
    await this.ensureReady();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const changes = await this.enqueueBatchedWrite(
        () =>
          Number(
            this.getDatabase()
              .prepare("UPDATE tasks SET last_user_message_at = MAX(COALESCE(last_user_message_at, 0), ?) WHERE workspace_key = ? AND task_id = ?")
              .run(params.at, resolveWorkspaceKey(params), params.taskId).changes,
          ),
        false,
      );
      if (changes > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** True when the indexed task row exists, is not deleted, and is currently archived (row #3402). */
  async isTaskArchived(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): Promise<boolean> {
    await this.ensureReady();
    const row = this.getDatabase()
      .prepare("SELECT archived, deleted FROM tasks WHERE workspace_key = ? AND task_id = ?")
      .get(resolveWorkspaceKey(params), params.taskId) as
      | { archived: number; deleted: number }
      | undefined;
    return Boolean(row && row.deleted === 0 && row.archived === 1);
  }

  /**
   * A new visible result was delivered to the task (ledger row 1840): a read task becomes unread, its
   * receipt advancing. A task that is already unread keeps its first unread result and its revision.
   */
  async noteVisibleResult(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): Promise<{ meta: OrvletTaskMeta; advanced: boolean }> {
    await this.ensureReady();
    return this.enqueueWrite(params, () => {
      const database = this.getDatabase();
      database.exec("BEGIN IMMEDIATE");
      try {
        const row = this.getTaskRow(params);
        if (!row || row.deleted === 1) {
          throw new Error(`task index There is no inside task: ${params.taskId}`);
        }
        const current = rowToMeta(row);
        if (typeof current.unreadAt === "number") {
          database.exec("COMMIT");
          return { meta: current, advanced: false };
        }
        const lastUnreadAt = Math.max(row.last_unread_at, row.unread_at ?? 0);
        const persisted = this.writeRecord({
          meta: { ...current, unreadAt: Math.max(Date.now(), lastUnreadAt + 1) },
          pinned: row.pinned === 1,
          archived: row.archived === 1,
          deleted: false,
          titleOverridden: row.title_overridden === 1,
          writeUnreadAt: true,
        });
        database.exec("COMMIT");
        return { meta: persisted, advanced: true };
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  async completeAppControlWorker(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    expectedParentTaskId: string;
  }): Promise<OrvletTaskMeta> {
    await this.ensureReady();
    return this.enqueueWrite(params, () => {
      const database = this.getDatabase();
      database.exec("BEGIN IMMEDIATE");
      try {
        const row = this.getTaskRow(params);
        if (!row || row.deleted === 1)
          throw new Error(`No worker task ${params.taskId} exists in this workspace.`);
        if (row.archived === 1)
          throw new Error(`Archived worker ${params.taskId} cannot be marked complete.`);
        const current = rowToMeta(row);
        if (
          workspaceKey(current) !== workspaceKey(params) ||
          current.parentTaskId !== params.expectedParentTaskId
        ) {
          throw new Error(
            `Task ${params.taskId} is not a direct worker of the requesting task in this workspace.`,
          );
        }
        if (!canCompleteAppControlWorker(current.workerWorkflow, current.status)) {
          throw new Error(
            "A worker can be marked complete after it is terminal and every review gate has been recorded.",
          );
        }
        // Replays also validate the current status and identity inside the writer transaction.
        if ((current.completedAt ?? 0) > 0) {
          database.exec("COMMIT");
          return current;
        }
        const persistedMeta = this.writeRecord({
          meta: {
            ...current,
            completedAt: Date.now(),
            unreadAt: undefined,
            updatedAt: Math.max(Date.now(), current.updatedAt),
          },
          pinned: row.pinned === 1,
          archived: false,
          deleted: false,
          titleOverridden: row.title_overridden === 1,
          writeUnreadAt: true,
        });
        database.exec("COMMIT");
        return persistedMeta;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  async recordAppControlWorkerGate(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    expectedParentTaskId: string;
    gate: AppControlWorkflowGate;
    result: "passed" | "not_required" | "changes_requested";
    evidence: string;
    requestId: string;
  }): Promise<OrvletTaskMeta> {
    await this.ensureReady();
    return this.enqueueWrite(params, () => {
      const database = this.getDatabase();
      database.exec("BEGIN IMMEDIATE");
      try {
        const row = this.getTaskRow(params);
        if (!row || row.deleted === 1)
          throw new Error(`No worker task ${params.taskId} exists in this workspace.`);
        if (row.archived === 1)
          throw new Error(`Archived worker ${params.taskId} cannot record gate changes.`);
        const current = rowToMeta(row);
        if (
          workspaceKey(current) !== workspaceKey(params) ||
          current.parentTaskId !== params.expectedParentTaskId
        ) {
          throw new Error(
            `Task ${params.taskId} is not a direct worker of the requesting task in this workspace.`,
          );
        }
        if (!current.workerWorkflow)
          throw new Error(`Task ${params.taskId} has no tracked worker workflow.`);
        const workerWorkflow = appendAppControlWorkflowGate(current.workerWorkflow, {
          gate: params.gate,
          result: params.result,
          evidence: params.evidence,
          requestId: params.requestId,
          verifiedAt: Date.now(),
        });
        if (workerWorkflow === current.workerWorkflow) {
          database.exec("COMMIT");
          return current;
        }
        const persistedMeta = this.writeRecord({
          meta: { ...current, workerWorkflow, updatedAt: Math.max(Date.now(), current.updatedAt) },
          pinned: row.pinned === 1,
          archived: row.archived === 1,
          deleted: false,
          titleOverridden: row.title_overridden === 1,
        });
        database.exec("COMMIT");
        return persistedMeta;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  async deleteArchivedTask(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): Promise<OrvletTaskMeta | null> {
    await this.ensureReady();
    return this.enqueueWrite(params, () => {
      const database = this.getDatabase();
      database.exec("BEGIN IMMEDIATE");
      try {
        const row = this.getTaskRow(params);
        // The confirmation box may be restored by the other end during the stay; the archive check must be with tombstone Writing in the associate affairs,
        // It can not be read before deleted/Not existing or jumping, avoiding re-testing from CLI seed after the resurrection.
        if (!row || row.deleted === 1 || row.archived !== 1) {
          database.exec("COMMIT");
          return null;
        }
        const meta = this.writeRecord({
          meta: tombstoneMeta(rowToMeta(row), true),
          pinned: false,
          archived: true,
          deleted: true,
          titleOverridden: false,
          searchableText: "",
        });
        this.deleteTaskGroupingReferencesReady(row.workspace_key, row.task_id);
        deleteTombstonedTaskContent(database, row.workspace_key, row.task_id);
        database.exec("COMMIT");
        this.compactAfterTaskDeletion();
        return meta;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  /** Deleted tasks of a workspace whose agent history is not confirmed deleted yet. */
  async listHistoryPurgePending(scope: { workspacePath: string; workspaceIdentity?: string }): Promise<string[]> {
    await this.ensureReadyForRead();
    const rows = this.getDatabase()
      .prepare("SELECT task_id FROM tasks WHERE workspace_key = ? AND deleted = 1")
      .all(workspaceKey(scope)) as Array<{ task_id: string }>;
    const pending: string[] = [];
    for (const { task_id: taskId } of rows) {
      const row = this.getTaskRow({ ...scope, taskId });
      if (row && rowToMeta(row).historyPurgePending === true) pending.push(taskId);
    }
    return pending;
  }

  /** The owning agent confirmed these deleted tasks' history is gone: no retry is needed. */
  async markHistoryPurged(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskIds: readonly string[];
  }): Promise<void> {
    await this.ensureReady();
    for (const taskId of new Set(params.taskIds)) {
      const target = { workspacePath: params.workspacePath, workspaceIdentity: params.workspaceIdentity, taskId };
      await this.enqueueWrite(target, () => {
        const row = this.getTaskRow(target);
        if (!row || row.deleted !== 1) return;
        this.writeRecord({
          meta: tombstoneMeta(rowToMeta(row), false),
          pinned: false,
          archived: row.archived === 1,
          deleted: true,
          titleOverridden: false,
          searchableText: "",
        });
      });
    }
  }

  private compactAfterTaskDeletion(): void {
    try {
      const { walCleared } = compactDeletedTaskContent(this.getDatabase());
      if (!walCleared) logger.info(undefined, "[TaskDeletion] task index log is in use; it is cleared at its next checkpoint");
    } catch (error) {
      logger.warn(undefined, "[TaskDeletion] compacting the task index failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async updateTaskState(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    patch: TaskIndexStatePatch;
  }): Promise<OrvletTaskMeta> {
    await this.ensureReady();
    return this.enqueueWrite(params, () => {
      const database = this.getDatabase();
      const deleting = params.patch.deleted === true;
      const requestedUnreadAt = params.patch.unreadAt;
      const allocatingUnreadAt = typeof requestedUnreadAt === "number";
      const mutatingUnreadAt = "unreadAt" in params.patch;
      const transactional = deleting || mutatingUnreadAt;
      if (transactional) {
        database.exec("BEGIN IMMEDIATE");
      }
      try {
        const row = this.getTaskRow(params);
        if (!row || row.deleted === 1) {
          throw new Error(`task index There is no inside task: ${params.taskId}`);
        }
        // A stale rename must not write through to an archived row (specs/workbench-discovery-ui.md):
        // the caller's caches would present the success as an active task again. Unarchiving in the
        // same patch (archived: false) is the only title write an archived row accepts.
        if (row.archived === 1 && typeof params.patch.title === "string" && params.patch.archived !== false) {
          throw new Error(`task index task is archived: ${params.taskId}`);
        }
        const current = rowToMeta(row);
        // Mills of seconds may make the same task The two logic not read the same version,
        // and cleanse unreadAt The current value will be used again. You must SQLite Writing in the lock
        // Based on non-reinstalled permanent watermark Strictly distributed marker.
        const lastUnreadAt = Math.max(
          row.last_unread_at,
          row.unread_at ?? 0,
          current.unreadAt ?? 0,
        );
        const unreadAt = allocatingUnreadAt
          ? Math.max(requestedUnreadAt, lastUnreadAt + 1)
          : "unreadAt" in params.patch
            ? undefined
            : current.unreadAt;
        const nextMeta: OrvletTaskMeta = {
          ...current,
          ...(params.patch.workerCompletionRequestId && current.workerStartReceipt?.requestId === params.patch.workerCompletionRequestId && current.workerStartReceipt.assignment
            ? { workerStartReceipt: { ...current.workerStartReceipt, assignment: { ...current.workerStartReceipt.assignment, completionDelivered: true as const } } } : {}),
          title: params.patch.title ?? current.title,
          titleOverridden: params.patch.titleOverridden ?? current.titleOverridden,
          model: params.patch.model ?? current.model,
          updatedAt: params.patch.updatedAt ?? current.updatedAt,
          unreadAt,
          completedAt:
            ("completedAt" in params.patch ? params.patch.completedAt : current.completedAt) ||
            undefined,
          status: params.patch.status ?? current.status,
          lastError: "lastError" in params.patch ? params.patch.lastError : current.lastError,
          target: "target" in params.patch ? params.patch.target : current.target,
          archivedWithTaskId:
            "archivedWithTaskId" in params.patch
              ? params.patch.archivedWithTaskId
              : current.archivedWithTaskId,
          parentTaskId:
            "parentTaskId" in params.patch ? (params.patch.parentTaskId ?? undefined) : current.parentTaskId,
          parentWorkspace:
            "parentWorkspace" in params.patch ? (params.patch.parentWorkspace ?? undefined) : current.parentWorkspace,
          siblingOrder: "siblingOrder" in params.patch ? params.patch.siblingOrder : current.siblingOrder,
          tags: "tags" in params.patch ? params.patch.tags : current.tags,
        };
        const persistedMeta = this.writeRecord({
          // A deleted task's tombstone keeps no text (specs/task-history-deletion.md).
          meta: deleting ? tombstoneMeta(nextMeta, true) : nextMeta,
          pinned: deleting ? false : (params.patch.pinned ?? row.pinned === 1),
          archived: params.patch.archived ?? row.archived === 1,
          deleted: params.patch.deleted ?? row.deleted === 1,
          titleOverridden: deleting ? false : (params.patch.titleOverridden ?? row.title_overridden === 1),
          writeUnreadAt: mutatingUnreadAt,
          ...(deleting ? { searchableText: "" } : {}),
        });
        if (deleting) {
          // Remove the label and grouped Citations must be submitted by atoms; otherwise any of the inscriptions will fail
          // sessions-index The content, task visible and SQLite The group is in a long-term contradictory state.
          this.deleteTaskGroupingReferencesReady(row.workspace_key, row.task_id);
          deleteTombstonedTaskContent(database, row.workspace_key, row.task_id);
        }
        if (transactional) database.exec("COMMIT");
        if (deleting) this.compactAfterTaskDeletion();
        return persistedMeta;
      } catch (error) {
        if (transactional) database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  /**
   * Clears the user's done flag when the task's next turn starts (specs/task-quick-actions.md §3).
   * Returns the new meta, or null when the task has no flag (nothing is written).
   */
  async clearTaskCompleted(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): Promise<OrvletTaskMeta | null> {
    await this.ensureReady();
    return this.enqueueWrite(params, () => {
      const row = this.getTaskRow(params);
      if (!row || row.deleted === 1) return null;
      const current = rowToMeta(row);
      if (!current.completedAt) return null;
      return this.writeRecord({
        meta: { ...current, completedAt: undefined },
        pinned: row.pinned === 1,
        archived: row.archived === 1,
        deleted: row.deleted === 1,
        titleOverridden: row.title_overridden === 1,
      });
    });
  }

  async applyAgentPatch(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    patch: Pick<
      TaskIndexStatePatch,
      | "title"
      | "status"
      | "lastError"
      | "target"
      | "updatedAt"
      | "providerBrand"
      | "startupPhase"
      | "parkedOnSubagents"
      | "activeSubagentCount"
    >;
  }): Promise<OrvletTaskMeta | null> {
    await this.ensureReady();
    return this.enqueueBatchedWrite(() => {
      const row = this.getTaskRow(params);
      if (!row || row.deleted === 1) {
        return null;
      }
      const current = rowToMeta(row);
      const canAcceptAgentTitle = row.title_overridden !== 1;
      const nextMeta: OrvletTaskMeta = {
        ...current,
        title: canAcceptAgentTitle && params.patch.title ? params.patch.title : current.title,
        titleOverridden: row.title_overridden === 1,
        updatedAt: params.patch.updatedAt ?? current.updatedAt,
        status: params.patch.status ?? current.status,
        lastError: "lastError" in params.patch ? params.patch.lastError : current.lastError,
        target: "target" in params.patch ? params.patch.target : current.target,
        ...("providerBrand" in params.patch ? { providerBrand: params.patch.providerBrand } : {}),
        ...("startupPhase" in params.patch ? { startupPhase: params.patch.startupPhase } : {}),
        ...("parkedOnSubagents" in params.patch ? { parkedOnSubagents: params.patch.parkedOnSubagents } : {}),
        ...("activeSubagentCount" in params.patch ? { activeSubagentCount: params.patch.activeSubagentCount } : {}),
      };
      return this.writeRecord({
        meta: nextMeta,
        pinned: row.pinned === 1,
        archived: row.archived === 1,
        deleted: row.deleted === 1,
        titleOverridden: row.title_overridden === 1,
      });
    }, this.shouldFlushMetaImmediately(params.patch));
  }

  private relocateTaskRowInTransaction(
    database: ReturnType<TaskIndexRepo["getDatabase"]>,
    params: import("@orvlet/shared/task-workspace-move").TaskWorkspaceMoveParams & { confirmedDestination?: boolean },
  ): OrvletTaskMeta {
    const source = this.getTaskRow({ ...params.source, taskId: params.taskId });
    const destination = this.getTaskRow({ ...params.destination, taskId: params.taskId });
    if (!source && destination && destination.deleted !== 1 && params.confirmedDestination) {
      return rowToMeta(destination);
    }
    if (!source || source.deleted === 1 || destination?.deleted === 1 || (destination && !params.confirmedDestination)) {
      throw new Error("The task index workspace binding changed; the move projection was refused.");
    }
    // Refuse malformed/locked metadata rather than replacing the original bytes with a fallback.
    orvletTaskMetaSchema.parse(JSON.parse(openTaskValue(source.task_id, "meta_json", source.meta_json)));
    const current = rowToMeta(source);
    if (params.recoveryIdentity && current.createdAt !== params.recoveryIdentity.createdAt) {
      throw new Error("The approved move recovery identity changed.");
    }
    const projected = destination ? rowToMeta(destination) : undefined;
    if (projected && (projected.traceId !== current.traceId || projected.createdAt !== current.createdAt)) {
      throw new Error("The destination projection is a different task identity.");
    }
    if (projected?.tags && current.tags && JSON.stringify(projected.tags) !== JSON.stringify(current.tags)) {
      throw new Error("The destination tags conflict with source organizational metadata.");
    }
    if (current.parentTaskId || current.workerWorkflow || current.cronAutomationId || current.offPeakTaskId) {
      throw new Error("A linked or scheduled task cannot move independently.");
    }
    this.writeRecord({
      meta: {
        ...current,
        ...projected,
        tags: current.tags ?? projected?.tags,
        siblingOrder: current.siblingOrder ?? projected?.siblingOrder,
        completedAt: current.completedAt || projected?.completedAt,
        unreadAt: current.unreadAt ?? projected?.unreadAt,
        title: source.title_overridden === 1 ? current.title : projected?.title ?? current.title,
        workspacePath: params.destination.workspacePath,
        workspaceIdentity: params.destination.workspaceIdentity,
        updatedAt: Date.now(),
      },
      pinned: source.pinned === 1 || destination?.pinned === 1,
      archived: source.archived === 1 || destination?.archived === 1,
      deleted: false,
      titleOverridden: source.title_overridden === 1 || destination?.title_overridden === 1,
      searchableText: rowSearchableText(destination ?? source) || rowSearchableText(source),
    });
    const quote = (name: string) => `"${name.replace(/"/gu, '""')}"`;
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    for (const { name } of tables) {
      if (name === "tasks" || name.startsWith("tasks_fts")) continue;
      const info = database.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{ name: string; pk: number }>;
      const columns = info.map((column) => column.name);
      if (!columns.includes("workspace_key") || !columns.includes("task_id")) continue;
      if (destination && name === "task_group_members") {
        const original = database.prepare("SELECT group_id FROM task_group_members WHERE workspace_key=? AND task_id=?").get(workspaceKey(params.source), params.taskId) as { group_id: string } | undefined;
        const existing = database.prepare("SELECT group_id FROM task_group_members WHERE workspace_key=? AND task_id=?").get(workspaceKey(params.destination), params.taskId) as { group_id: string } | undefined;
        if (original && existing) {
          const derived = database.prepare("SELECT 1 FROM task_group_workspace_bootstraps WHERE workspace_key=? AND group_id=?").get(workspaceKey(params.destination), existing.group_id);
          if (original.group_id !== existing.group_id && !derived) throw new Error("The destination collection conflicts with the source collection.");
          database.prepare("DELETE FROM task_group_members WHERE workspace_key=? AND task_id=?").run(workspaceKey(params.destination), params.taskId);
        }
      }
      const assignments = ["workspace_key = ?"];
      const values: Array<string | null> = [workspaceKey(params.destination)];
      if (columns.includes("workspace_path")) { assignments.push("workspace_path = ?"); values.push(params.destination.workspacePath); }
      if (columns.includes("workspace_identity")) { assignments.push("workspace_identity = ?"); values.push(params.destination.workspaceIdentity ?? null); }
      database.prepare(`UPDATE OR IGNORE ${quote(name)} SET ${assignments.join(", ")} WHERE workspace_key = ? AND task_id = ?`)
        .run(...values, workspaceKey(params.source), params.taskId);
      const remaining = database.prepare(`SELECT * FROM ${quote(name)} WHERE workspace_key=? AND task_id=?`).all(workspaceKey(params.source), params.taskId) as Array<Record<string, import("node:sqlite").SQLOutputValue>>;
      const scopeColumns = new Set(["workspace_key", "workspace_path", "workspace_identity"]);
      const keys = info.filter((column) => column.pk && !scopeColumns.has(column.name)).map((column) => column.name);
      for (const row of remaining) {
        if (!keys.length) throw new Error(`Scoped metadata conflict in ${name}.`);
        const predicate = keys.map((key) => `${quote(key)} IS ?`).join(" AND ");
        const args = keys.map((key) => row[key]!);
        const other = database.prepare(`SELECT * FROM ${quote(name)} WHERE workspace_key=? AND task_id=? AND ${predicate}`).get(workspaceKey(params.destination), params.taskId, ...args) as typeof row | undefined;
        const equal = other && columns.filter((column) => !scopeColumns.has(column)).every((column) => {
          const left = row[column], right = other[column];
          return left instanceof Uint8Array && right instanceof Uint8Array ? Buffer.from(left).equals(Buffer.from(right)) : left === right;
        });
        if (!equal) throw new Error(`Scoped metadata conflict in ${name}; both projections were preserved.`);
        database.prepare(`DELETE FROM ${quote(name)} WHERE workspace_key=? AND task_id=? AND ${predicate}`).run(workspaceKey(params.source), params.taskId, ...args);
      }
    }
    database.prepare("UPDATE tasks SET read_revision=MAX(COALESCE(read_revision,0),?), last_unread_at=MAX(COALESCE(last_unread_at,0),?), last_user_message_at=MAX(COALESCE(last_user_message_at,0),?) WHERE workspace_key=? AND task_id=?")
      .run(source.read_revision ?? 0, source.last_unread_at ?? 0, source.last_user_message_at ?? 0, workspaceKey(params.destination), params.taskId);
    database.prepare("DELETE FROM tasks WHERE workspace_key = ? AND task_id = ?").run(workspaceKey(params.source), params.taskId);
    return rowToMeta(this.getTaskRow({ ...params.destination, taskId: params.taskId })!);
  }

  /** Derived projection of the runtime's durable workspace move; retries repair the same destination. */
  async moveTaskWorkspace(params: import("@orvlet/shared/task-workspace-move").TaskWorkspaceMoveParams & { confirmedDestination?: boolean }): Promise<OrvletTaskMeta> {
    await this.ensureReady();
    return this.enqueueWrite({ ...params.source, taskId: params.taskId }, () => {
      const database = this.getDatabase();
      database.exec("BEGIN IMMEDIATE");
      try {
        const moved = this.relocateTaskRowInTransaction(database, params);
        database.exec("COMMIT");
        return moved;
      } catch (error) { database.exec("ROLLBACK"); throw error; }
    });
  }

  /** Row #1836: atomically relocates multiple task index rows to one destination in a single SQLite transaction. */
  async moveTasksWorkspace(params: {
    items: readonly (import("@orvlet/shared/task-workspace-move").TaskWorkspaceBulkMoveItem & { confirmedDestination?: boolean })[];
    destination: import("@orvlet/shared/task-workspace-move").TaskMoveWorkspace;
  }): Promise<OrvletTaskMeta[]> {
    await this.ensureReady();
    if (params.items.length === 0) return [];
    return this.enqueueWrite({ ...params.destination, taskId: "__bulk_move__" }, () => {
      const database = this.getDatabase();
      database.exec("BEGIN IMMEDIATE");
      try {
        const moved: OrvletTaskMeta[] = [];
        for (const item of params.items) {
          moved.push(
            this.relocateTaskRowInTransaction(database, {
              taskId: item.taskId,
              source: item.source,
              destination: params.destination,
              ...(item.recoveryIdentity ? { recoveryIdentity: item.recoveryIdentity } : {}),
              ...(item.confirmedDestination ? { confirmedDestination: item.confirmedDestination } : {}),
            }),
          );
        }
        database.exec("COMMIT");
        return moved;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  async listTaskMetas(params: {
    workspacePath?: string;
    workspaceIdentity?: string;
    provider?: OrvletProvider;
    pinned?: boolean;
    archived?: boolean;
    includeDeleted?: boolean;
  }): Promise<OrvletTaskMeta[]> {
    await this.ensureReadyForRead();
    // listTaskMetas Support is not workspacePath The entire task, but workspaceKey Only accept the must-fill path.
    // First, make it clear workspace target, Avoid the type layer to put the full volume of queries and workspace Question is mixed.
    const targetWorkspaceKey = params.workspacePath
      ? workspaceKey({
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
        })
      : null;
    const rows = this.getDatabase()
      .prepare(
        `SELECT
          workspace_key,
          workspace_path,
          workspace_identity,
          task_id,
          title,
          task_status,
          provider,
          mode,
          model,
          migration_source,
          forked_from_task_id,
          cron_automation_id,
          off_peak_task_id,
          created_at,
          updated_at,
          unread_at,
          read_revision,
          last_user_message_at,
          pinned,
          archived,
          deleted,
          title_overridden,
          searchable_text,
          sealed_text,
          meta_json
        FROM tasks
        WHERE (@workspace_key IS NULL OR workspace_key = @workspace_key)
          AND (@include_deleted = 1 OR deleted = 0)
          -- specified according to request runtime provider Filter; the migration source remains in migration_source.
          AND (@provider IS NULL OR provider = @provider)
          AND (@pinned IS NULL OR pinned = @pinned)
          AND (@archived IS NULL OR archived = @archived)
        ORDER BY updated_at DESC, created_at DESC, task_id DESC`,
      )
      .all({
        workspace_key: targetWorkspaceKey,
        include_deleted: params.includeDeleted ? 1 : 0,
        provider: params.provider ?? null,
        pinned: typeof params.pinned === "boolean" ? (params.pinned ? 1 : 0) : null,
        archived: typeof params.archived === "boolean" ? (params.archived ? 1 : 0) : null,
      }) as unknown as TaskIndexRow[];
    return rows.map(rowToMeta);
  }

  /**
   * to read workspace Removing below tombstone.
   *
   * CLI session store will continue to keep the session content; if the list join read-only active/pinned/archived,
   * deleted task Because of ‘not there’ archived The collection was misdefined as normal task, And reappears after the cold start.
   */
  async listDeletedTaskIds(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    provider?: OrvletProvider;
  }): Promise<string[]> {
    await this.ensureReadyForRead();
    const workspaceKeyValue = workspaceKey({
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
    });
    const rows = this.getDatabase()
      .prepare(
        `SELECT task_id
        FROM tasks
        WHERE workspace_key = @workspace_key
          AND deleted = 1
          AND (@provider IS NULL OR provider = @provider)
        ORDER BY task_id`,
      )
      .all({
        workspace_key: workspaceKeyValue,
        provider: params.provider ?? null,
      }) as Array<{ task_id: string }>;
    return rows.map((row) => row.task_id);
  }

  /**
   * Listing some automation All produced cron session (used automation Detailed information and related inquiries).
   * go to cron_automation_id Indicate column, only returned unleashed session, Repeated according to the creation time.
   */
  async listSessionsByAutomation(automationId: string): Promise<OrvletTaskMeta[]> {
    await this.ensureReadyForRead();
    const rows = this.getDatabase()
      .prepare(
        `SELECT
          workspace_key,
          workspace_path,
          workspace_identity,
          task_id,
          title,
          task_status,
          provider,
          mode,
          model,
          migration_source,
          forked_from_task_id,
          cron_automation_id,
          off_peak_task_id,
          created_at,
          updated_at,
          unread_at,
          read_revision,
          last_user_message_at,
          pinned,
          archived,
          deleted,
          title_overridden,
          searchable_text,
          sealed_text,
          meta_json
        FROM tasks
        WHERE cron_automation_id = @automation_id
          AND deleted = 0
        ORDER BY created_at DESC, task_id DESC`,
      )
      .all({ automation_id: automationId }) as unknown as TaskIndexRow[];
    return rows.map(rowToMeta);
  }

  async queryTaskList(
    params: OrvletTaskListQuery & { provider?: OrvletProvider },
  ): Promise<OrvletTaskListResult> {
    await this.ensureReadyForRead();
    const workspaceKeys = normalizeWorkspaceKeys(params.workspaceScopes);
    if (workspaceKeys.length === 0) {
      return { items: [], total: 0, hasMore: false };
    }

    const search = params.search?.trim() || null;
    const where = ["deleted = 0", `workspace_key IN (${workspaceKeys.map(() => "?").join(", ")})`];
    const args: Array<string | number> = [...workspaceKeys];
    if (params.provider) {
      appendOrvletAgentIndexedProviderFilter(where, args, params.provider);
    }
    if (params.kind === "pinned") {
      where.push("pinned = 1", "archived = 0");
    } else if (params.kind === "archived") {
      where.push("archived = 1");
    } else {
      where.push("pinned = 0", "archived = 0");
    }

    const limit = normalizeLimit(params.limit);
    const orderBy =
      params.sortBy === "created"
        ? "created_at DESC, updated_at DESC, task_id DESC"
        : "updated_at DESC, created_at DESC, task_id DESC";
    // specs/session-search.md: a search uses the full-text index first (relevance order) and falls
    // back to the substring match, so the palette and the SearchSessions tool rank the same way.
    const { rows, total } = search
      ? this.selectSearchMatches({ where, args, search, limit, fallbackOrderBy: orderBy }).selection
      : this.selectTaskRows({ where, args, orderBy, limit });
    const workspacePurposeByKey = new Map(
      params.workspaceScopes.flatMap((scope) =>
        scope.workspacePurpose ? [[workspaceKey(scope), scope.workspacePurpose] as const] : [],
      ),
    );

    return {
      items: rows.map((row) => {
        const item = rowToTaskListItem(row, search);
        const workspacePurpose = workspacePurposeByKey.get(row.workspace_key);
        return workspacePurpose ? { ...item, workspacePurpose } : item;
      }),
      total,
      hasMore: total > rows.length,
    };
  }

  /**
   * SearchSessions (specs/session-search.md): tasks of one workspace key only, never by path for a
   * remote identity. The caller passes the key of the runtime that asked; the model cannot pick it.
   */
  async searchSessions(params: {
    workspaceKey: string;
    query: string;
    limit: number;
    excludeTaskId?: string;
    embedTexts?: SessionSearchEmbeddingPort;
  }): Promise<TaskSessionSearchResult> {
    await this.ensureReadyForRead();
    const key = params.workspaceKey.trim();
    const query = params.query.trim();
    if (!key || !query) return { match: "none", total: 0, items: [] };
    const where = [
      "deleted = 0",
      "workspace_key = ?",
      "provider = ?",
      "task_id LIKE 'sess\\_%' ESCAPE '\\'",
    ];
    const args: Array<string | number> = [key, ORVLET_AGENT_PROVIDER];
    if (params.excludeTaskId) {
      where.push("task_id <> ?");
      args.push(params.excludeTaskId);
    }
    const limit = Math.max(1, Math.min(50, Math.trunc(params.limit)));
    const lexical = this.selectSearchMatches({
      where,
      args,
      search: query,
      limit: Math.max(64, limit * 4),
      fallbackOrderBy: "updated_at DESC, created_at DESC, task_id DESC",
    });

    const keywordResult = (): TaskSessionSearchResult => ({
      match: lexical.selection.total > 0 ? lexical.match : "none",
      total: lexical.selection.total,
      items: lexical.selection.rows.slice(0, limit).map((row) => taskSessionSearchItem(row, query)),
    });
    if (!params.embedTexts) return keywordResult();

    try {
      return (
        (await this.searchSessionsWithVectors({
          query,
          limit,
          where,
          args,
          lexical,
          embedTexts: params.embedTexts,
        })) ?? keywordResult()
      );
    } catch {
      return keywordResult();
    }
  }

  private async searchSessionsWithVectors(params: {
    query: string;
    limit: number;
    where: readonly string[];
    args: ReadonlyArray<string | number>;
    lexical: {
      match: "fulltext" | "substring";
      selection: { rows: TaskIndexRow[]; total: number };
    };
    embedTexts: SessionSearchEmbeddingPort;
  }): Promise<TaskSessionSearchResult | null> {
    const database = this.getDatabase();
    const { query, limit, where, args } = params;
    let queryResponse: OrvletEmbedTextsResponse;
    try {
      queryResponse = await params.embedTexts({
        texts: [query],
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      return null;
    }
    if (
      !queryResponse.ok ||
      !queryResponse.identity.trim() ||
      queryResponse.vectors.length !== 1 ||
      !isUsableEmbedding(queryResponse.vectors[0]!)
    )
      return null;
    const queryVector = queryResponse.vectors[0]!;

    const missingRows = database
      .prepare(
        `SELECT tasks.*
         FROM tasks
         LEFT JOIN task_session_embeddings AS cached
           ON cached.workspace_key = tasks.workspace_key
           AND cached.task_id = tasks.task_id
           AND cached.encoder_identity = ?
         WHERE ${where.map(qualifyTaskColumnFilter).join(" AND ")}
           AND cached.task_id IS NULL
           AND (tasks.title <> '' OR tasks.searchable_text <> '' OR tasks.sealed_text IS NOT NULL)
         ORDER BY tasks.updated_at DESC, tasks.created_at DESC, tasks.task_id DESC
         LIMIT ?`,
      )
      .all(
        queryResponse.identity,
        ...args,
        SESSION_SEARCH_EMBEDDING_BACKFILL_LIMIT,
      ) as unknown as TaskIndexRow[];

    const candidates = missingRows.flatMap((row) => {
      const source = sessionEmbeddingSource(row);
      return source ? [{ row, ...source }] : [];
    });
    const anyCached = (): boolean =>
      Boolean(
        database
          .prepare(
            `SELECT 1 FROM task_session_embeddings AS cached
             JOIN tasks ON tasks.workspace_key = cached.workspace_key AND tasks.task_id = cached.task_id
             WHERE ${where.map(qualifyTaskColumnFilter).join(" AND ")}
               AND cached.encoder_identity = ?
             LIMIT 1`,
          )
          .get(...args, queryResponse.identity),
      );
    if (candidates.length > 0) {
      let candidateResponse: OrvletEmbedTextsResponse;
      try {
        candidateResponse = await params.embedTexts({
          texts: candidates.map((candidate) => candidate.text),
          signal: AbortSignal.timeout(12_000),
        });
      } catch {
        candidateResponse = {
          ok: false,
          reason: "failed",
          errorMessage: "Session embedding failed.",
        };
      }
      if (
        candidateResponse.ok &&
        candidateResponse.identity === queryResponse.identity &&
        candidateResponse.vectors.length === candidates.length &&
        candidateResponse.vectors.every(
          (vector) => isUsableEmbedding(vector) && vector.length === queryVector.length,
        )
      ) {
        database.exec("BEGIN IMMEDIATE");
        try {
          const readCurrent = database.prepare(
            "SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ? AND deleted = 0",
          );
          const removeOtherEncoders = database.prepare(
            "DELETE FROM task_session_embeddings WHERE workspace_key = ? AND task_id = ? AND encoder_identity <> ?",
          );
          const upsert = database.prepare(
            `INSERT INTO task_session_embeddings (
               workspace_key, task_id, encoder_identity, payload, updated_at
             ) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(workspace_key, task_id, encoder_identity) DO UPDATE SET
               payload = excluded.payload, updated_at = excluded.updated_at`,
          );
          for (let index = 0; index < candidates.length; index += 1) {
            const candidate = candidates[index]!;
            const current = readCurrent.get(candidate.row.workspace_key, candidate.row.task_id) as
              | TaskIndexRow
              | undefined;
            if (
              !current ||
              current.provider !== ORVLET_AGENT_PROVIDER ||
              !current.task_id.startsWith("sess_")
            )
              continue;
            const currentSource = sessionEmbeddingSource(current);
            if (!currentSource || currentSource.sourceDigest !== candidate.sourceDigest) continue;
            const payload = encodeSessionEmbedding(
              candidateResponse.vectors[index]!,
              currentSource.sourceDigest,
            );
            if (!payload) continue;
            const sealed = sealSessionEmbeddingValue(
              database,
              current.workspace_key,
              current.task_id,
              queryResponse.identity,
              payload,
            );
            removeOtherEncoders.run(current.workspace_key, current.task_id, queryResponse.identity);
            upsert.run(
              current.workspace_key,
              current.task_id,
              queryResponse.identity,
              Buffer.from(sealed, "utf8"),
              Date.now(),
            );
          }
          database.exec("COMMIT");
        } catch {
          if (database.isTransaction) database.exec("ROLLBACK");
          return null;
        }
      }
    }
    if (!anyCached()) return null;

    const lexicalRows = params.lexical.selection.rows;
    const semanticCandidateLimit = limit + lexicalRows.length;
    const semanticMatches: SessionSemanticCandidate[] = [];
    const lexicalSemanticCandidates = new Map<string, SessionSemanticCandidate>();
    const lexicalSemanticRankCounts = new Map<string, number>();
    let semanticTotal = 0;
    let lexicalSemanticOverlap = 0;
    const invalidVectorRows: SessionEmbeddingDbRow[] = [];
    const invalidVectorKeys = new Set<string>();
    const rememberInvalidVector = (vectorRow: SessionEmbeddingDbRow) => {
      const key = JSON.stringify([
        vectorRow.workspace_key,
        vectorRow.task_id,
        vectorRow.encoder_identity,
      ]);
      if (
        invalidVectorRows.length < SESSION_SEARCH_VECTOR_SCAN_PAGE_SIZE &&
        !invalidVectorKeys.has(key)
      ) {
        invalidVectorKeys.add(key);
        invalidVectorRows.push(vectorRow);
      }
    };
    const decodeSemanticCandidate = (
      vectorRow: SessionEmbeddingDbRow,
    ): SessionSemanticCandidate | null => {
      const source = sessionEmbeddingSource(vectorRow);
      if (!source) return null;
      const storedPayload = openSessionEmbeddingValue(
        vectorRow.workspace_key,
        vectorRow.task_id,
        vectorRow.encoder_identity,
        vectorRow.embedding_payload,
      );
      const stored = decodeSessionEmbedding(storedPayload);
      if (!stored || stored.sourceDigest !== source.sourceDigest) {
        rememberInvalidVector(vectorRow);
        return null;
      }
      const similarity = cosineSimilarity(queryVector, stored.vector);
      return similarity !== null && similarity >= SESSION_SEARCH_SEMANTIC_FLOOR
        ? { row: vectorRow, similarity }
        : null;
    };

    const scanPath = this.dbPath;
    if (!scanPath) return null;
    let scanDatabase: DatabaseSyncInstance | null = null;
    let scanTransactionOpen = false;
    try {
      // A separate read-only WAL snapshot lets the Host yield between bounded pages without
      // exposing a half-old, half-new candidate corpus or blocking task-index writes.
      scanDatabase = new DatabaseSync(scanPath, {
        readOnly: true,
        timeout: this.startupBusyTimeoutMs,
      });
      scanDatabase.exec("BEGIN");
      scanTransactionOpen = true;
      const cachedForScope = scanDatabase
        .prepare(
          `SELECT 1
           FROM task_session_embeddings AS cached
           JOIN tasks ON tasks.workspace_key = cached.workspace_key AND tasks.task_id = cached.task_id
           WHERE ${where.map(qualifyTaskColumnFilter).join(" AND ")}
             AND cached.encoder_identity = ?
           LIMIT 1`,
        )
        .get(...args, queryResponse.identity);
      if (!cachedForScope) {
        scanDatabase.exec("COMMIT");
        scanTransactionOpen = false;
        return null;
      }

      if (lexicalRows.length > 0) {
        const lexicalIds = lexicalRows.map((row) => row.task_id);
        const lexicalVectors = scanDatabase
          .prepare(
            `SELECT tasks.*, cached.encoder_identity, cached.payload AS embedding_payload
             FROM task_session_embeddings AS cached
             JOIN tasks ON tasks.workspace_key = cached.workspace_key AND tasks.task_id = cached.task_id
             WHERE ${where.map(qualifyTaskColumnFilter).join(" AND ")}
               AND cached.encoder_identity = ?
               AND tasks.task_id IN (${lexicalIds.map(() => "?").join(", ")})`,
          )
          .all(
            ...args,
            queryResponse.identity,
            ...lexicalIds,
          ) as unknown as SessionEmbeddingDbRow[];
        for (const vectorRow of lexicalVectors) {
          const candidate = decodeSemanticCandidate(vectorRow);
          if (!candidate) continue;
          lexicalSemanticCandidates.set(candidate.row.task_id, candidate);
          lexicalSemanticRankCounts.set(candidate.row.task_id, 0);
        }
      }

      const vectorFromWhere = `FROM tasks INDEXED BY idx_tasks_session_search_vector_order
         CROSS JOIN task_session_embeddings AS cached INDEXED BY idx_task_session_embeddings_encoder
         WHERE ${where.map(qualifyTaskColumnFilter).join(" AND ")}
           AND cached.workspace_key = tasks.workspace_key
           AND cached.task_id = tasks.task_id
           AND cached.encoder_identity = ?`;
      const vectorColumns =
        "SELECT tasks.*, cached.encoder_identity, cached.payload AS embedding_payload";
      const vectorOrder =
        "ORDER BY tasks.updated_at DESC, tasks.created_at DESC, tasks.task_id DESC";
      const firstPage = scanDatabase.prepare(
        `${vectorColumns} ${vectorFromWhere} ${vectorOrder} LIMIT ?`,
      );
      const nextPage = scanDatabase.prepare(
        `${vectorColumns} ${vectorFromWhere}
           AND (tasks.updated_at, tasks.created_at, tasks.task_id) < (?, ?, ?)
         ${vectorOrder} LIMIT ?`,
      );
      const scanDeadline = AbortSignal.timeout(12_000);
      let cursor: Pick<TaskIndexRow, "updated_at" | "created_at" | "task_id"> | null = null;
      while (true) {
        if (scanDeadline.aborted) throw scanDeadline.reason;
        const page = (cursor
          ? nextPage.all(
              ...args,
              queryResponse.identity,
              cursor.updated_at,
              cursor.created_at,
              cursor.task_id,
              SESSION_SEARCH_VECTOR_SCAN_PAGE_SIZE,
            )
          : firstPage.all(
              ...args,
              queryResponse.identity,
              SESSION_SEARCH_VECTOR_SCAN_PAGE_SIZE,
            )) as unknown as SessionEmbeddingDbRow[];
        if (page.length === 0) break;

        const pageMatches = page.flatMap((vectorRow) => {
          const candidate = decodeSemanticCandidate(vectorRow);
          return candidate ? [candidate] : [];
        });
        semanticTotal += pageMatches.length;
        const rankedPage = pageMatches.sort(compareSessionSemanticCandidates);
        lexicalSemanticOverlap += searchDecryptedTaskRows(
          rankedPage.map(({ row }) => row),
          query,
          rankedPage.length,
          {
            title: openedTitle,
            text: rowSearchableText,
          },
        ).selection.total;
        for (const candidate of lexicalSemanticCandidates.values()) {
          lexicalSemanticRankCounts.set(
            candidate.row.task_id,
            (lexicalSemanticRankCounts.get(candidate.row.task_id) ?? 0) +
              countSessionSemanticCandidatesBefore(rankedPage, candidate),
          );
        }
        for (const candidate of rankedPage) {
          retainTopSessionSemanticCandidate(semanticMatches, candidate, semanticCandidateLimit);
        }

        const last = page.at(-1)!;
        cursor = {
          updated_at: last.updated_at,
          created_at: last.created_at,
          task_id: last.task_id,
        };
        if (page.length < SESSION_SEARCH_VECTOR_SCAN_PAGE_SIZE) break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (scanDeadline.aborted) throw scanDeadline.reason;
      scanDatabase.exec("COMMIT");
      scanTransactionOpen = false;
    } catch {
      if (scanDatabase && scanTransactionOpen) {
        try {
          scanDatabase.exec("ROLLBACK");
        } catch {
          // Preserve keyword fallback if a read snapshot is already closed.
        }
      }
      return null;
    } finally {
      try {
        scanDatabase?.close();
      } catch {
        // A failed read snapshot must not prevent keyword search.
      }
    }

    if (invalidVectorRows.length > 0) {
      const removeInvalid = database.prepare(
        `DELETE FROM task_session_embeddings
         WHERE workspace_key = ? AND task_id = ? AND encoder_identity = ? AND payload = ?`,
      );
      for (const row of invalidVectorRows)
        removeInvalid.run(
          row.workspace_key,
          row.task_id,
          row.encoder_identity,
          row.embedding_payload,
        );
    }

    semanticMatches.sort(compareSessionSemanticCandidates);
    const semanticRanks = new Map(
      semanticMatches.map((entry, index) => [entry.row.task_id, index + 1]),
    );
    for (const [taskId, rankedBefore] of lexicalSemanticRankCounts) {
      if (!semanticRanks.has(taskId)) semanticRanks.set(taskId, rankedBefore + 1);
    }

    const fused = new Map<string, { row: TaskIndexRow; score: number }>();
    lexicalRows.forEach((row, index) => {
      fused.set(row.task_id, {
        row,
        score: reciprocalRankFusionScore(index + 1, semanticRanks.get(row.task_id)),
      });
    });
    semanticMatches.forEach(({ row }, index) => {
      if (!fused.has(row.task_id))
        fused.set(row.task_id, { row, score: reciprocalRankFusionScore(undefined, index + 1) });
    });
    const ranked = [...fused.values()].sort(
      (left, right) =>
        right.score - left.score ||
        right.row.updated_at - left.row.updated_at ||
        right.row.created_at - left.row.created_at ||
        right.row.task_id.localeCompare(left.row.task_id),
    );
    const hasSemantic = semanticTotal > 0;
    const hasLexical = params.lexical.selection.total > 0;
    return {
      match: hasSemantic
        ? hasLexical
          ? "hybrid"
          : "semantic"
        : hasLexical
          ? params.lexical.match
          : "none",
      total: params.lexical.selection.total + semanticTotal - lexicalSemanticOverlap,
      items: ranked.slice(0, limit).map(({ row }) => taskSessionSearchItem(row, query)),
    };
  }

  // ---- Task annotations (specs/session-chapters.md, specs/suggested-tasks.md) ----

  async listTaskAnnotations(params: TaskAnnotationScope): Promise<{
    chapterPins: ChapterPinRecord[];
    suggestions: SuggestedTaskRecord[];
  }> {
    await this.ensureReadyForRead();
    const database = this.getDatabase();
    const key = workspaceKey(params);
    return {
      chapterPins: listChapterPins(database, key, params.taskId),
      suggestions: listSuggestedTasks(database, key, params.taskId),
    };
  }

  async setChapterPin(
    params: TaskAnnotationScope & { rowKey: string; title: string | null },
  ): Promise<boolean> {
    await this.ensureReady();
    return this.enqueueWrite(params, () => {
      const database = this.getDatabase();
      const key = workspaceKey(params);
      return params.title === null
        ? unpinChapter(database, key, params.taskId, params.rowKey)
        : pinChapter(
            database,
            key,
            params.taskId,
            { rowKey: params.rowKey, title: params.title },
            Date.now(),
          );
    });
  }

  // ---- Per-task provider account (specs/provider-account-switcher.md, "Per-task account") ----

  async getTaskProviderAccount(
    params: TaskAnnotationScope & { providerId: string },
  ): Promise<string | null> {
    await this.ensureReadyForRead();
    return getTaskProviderAccountId(
      this.getDatabase(),
      workspaceKey(params),
      params.taskId,
      params.providerId,
    );
  }

  async setTaskProviderAccount(
    params: TaskAnnotationScope & { providerId: string; accountId: string | null },
  ): Promise<boolean> {
    await this.ensureReady();
    return this.enqueueWrite(params, () =>
      setTaskProviderAccountId(
        this.getDatabase(),
        workspaceKey(params),
        params.taskId,
        params.providerId,
        params.accountId,
        Date.now(),
      ),
    );
  }

  async addSuggestedTask(
    params: TaskAnnotationScope & {
      toolCallId: string;
      title: string;
      prompt: string;
      reason: string;
    },
  ): Promise<{ suggestionId: string; created: boolean }> {
    await this.ensureReady();
    return this.enqueueWrite(params, () =>
      insertSuggestedTask(
        this.getDatabase(),
        workspaceKey(params),
        params.taskId,
        params,
        Date.now(),
      ),
    );
  }

  async closeSuggestedTask(
    params: TaskAnnotationScope & {
      suggestionId: string;
      status: "started" | "dismissed";
      closedBy: "user" | "agent";
      startedTaskId?: string;
    },
  ): Promise<"closed" | "already_closed" | "not_found"> {
    await this.ensureReady();
    return this.enqueueWrite(params, () =>
      closeSuggestedTask(
        this.getDatabase(),
        workspaceKey(params),
        params.taskId,
        params.suggestionId,
        {
          status: params.status,
          closedBy: params.closedBy,
          ...(params.startedTaskId ? { startedTaskId: params.startedTaskId } : {}),
        },
        Date.now(),
      ),
    );
  }

  private selectSearchMatches(params: {
    where: readonly string[];
    args: ReadonlyArray<string | number>;
    search: string;
    limit: number | null;
    fallbackOrderBy: string;
  }): { match: "fulltext" | "substring"; selection: { rows: TaskIndexRow[]; total: number } } {
    const primary = this.selectTextSearchMatches(params);
    // Search by branch (specs/session-search.md): tasks whose branch name matches follow the text
    // matches, newest first, without repeating a task the text already found.
    const branchRows = [...this.selectBranchMatches(params), ...this.selectPullRequestMatches(params)];
    if (branchRows.length === 0) return primary;
    const all = primary.selection.total > primary.selection.rows.length
      ? this.selectTextSearchMatches({ ...params, limit: null }).selection.rows
      : primary.selection.rows;
    const rowKey = (row: TaskIndexRow) => `${row.workspace_key}\u0000${row.task_id}`;
    const seen = new Set(all.map(rowKey));
    const extra = branchRows.filter((row) => {
      if (seen.has(rowKey(row))) return false;
      seen.add(rowKey(row));
      return true;
    });
    if (extra.length === 0) return primary;
    const merged = [...all, ...extra];
    return {
      match: primary.selection.total > 0 ? primary.match : "substring",
      selection: {
        rows: params.limit === null ? merged : merged.slice(0, params.limit),
        total: merged.length,
      },
    };
  }

  private selectBranchMatches(params: {
    where: readonly string[];
    args: ReadonlyArray<string | number>;
    search: string;
    fallbackOrderBy: string;
  }): TaskIndexRow[] {
    const terms = branchSearchTerms(params.search);
    if (terms.length === 0) return [];
    if (readTaskStorageGuard(this.getDatabase()).mode === "encrypted") {
      // meta_json is sealed in encrypted mode, so the branch is read from the decrypted rows of the same scope.
      return this.selectTaskRows({
        where: params.where,
        args: params.args,
        orderBy: params.fallbackOrderBy,
        limit: null,
      }).rows.filter((row) => branchMatchesTerms(rowToMeta(row).gitBranch, terms));
    }
    const clauses = terms.map(
      () => "LOWER(CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.gitBranch') END) LIKE ? ESCAPE '\\'",
    );
    return this.selectTaskRows({
      where: [...params.where, ...clauses],
      args: [...params.args, ...terms.map((term) => `%${escapeLikeTerm(term)}%`)],
      orderBy: params.fallbackOrderBy,
      limit: null,
    }).rows;
  }

  /** A query that is a pull request address, owner/repo#N or number finds the tasks that created that pull request. */
  private selectPullRequestMatches(params: {
    where: readonly string[];
    args: ReadonlyArray<string | number>;
    search: string;
    fallbackOrderBy: string;
  }): TaskIndexRow[] {
    const reference = parsePullRequestReference(params.search);
    if (!reference) return [];
    const encrypted = readTaskStorageGuard(this.getDatabase()).mode === "encrypted";
    const candidates = this.selectTaskRows({
      // In plain mode only rows that recorded a pull request are decoded; sealed meta_json cannot be filtered in SQL.
      where: encrypted ? params.where : [...params.where, "meta_json LIKE '%\"pullRequests\"%'"],
      args: params.args,
      orderBy: params.fallbackOrderBy,
      limit: null,
    }).rows;
    return candidates.filter((row) => rowToMeta(row).pullRequests?.some((link) => pullRequestLinkMatches(link, reference)));
  }

  private selectTextSearchMatches(params: {
    where: readonly string[];
    args: ReadonlyArray<string | number>;
    search: string;
    limit: number | null;
    fallbackOrderBy: string;
  }): { match: "fulltext" | "substring"; selection: { rows: TaskIndexRow[]; total: number } } {
    // specs/encrypted-storage.md "Search and indexing": the FTS index holds no text in encrypted
    // mode, so the candidate rows are decrypted and matched in memory with the same word rules.
    if (readTaskStorageGuard(this.getDatabase()).mode === "encrypted") {
      const candidates = this.selectTaskRows({
        where: params.where,
        args: params.args,
        orderBy: params.fallbackOrderBy,
        limit: null,
      }).rows;
      return searchDecryptedTaskRows(candidates, params.search, params.limit, {
        title: openedTitle,
        text: rowSearchableText,
      });
    }
    const matchExpression = buildTaskSearchMatchExpression(params.search);
    if (matchExpression) {
      const fulltext = this.selectTaskRows({
        where: [...params.where.map(qualifyTaskColumnFilter), "tasks_search_fts MATCH ?"],
        args: [...params.args, matchExpression],
        orderBy: `bm25(tasks_search_fts, ${TASK_SEARCH_BM25_WEIGHTS}), tasks.updated_at DESC, tasks.task_id DESC`,
        limit: params.limit,
        fullText: true,
      });
      if (fulltext.total > 0) return { match: "fulltext", selection: fulltext };
    }
    const like = `%${params.search.toLocaleLowerCase()}%`;
    return {
      match: "substring",
      selection: this.selectTaskRows({
        where: [...params.where, "(LOWER(title) LIKE ? OR LOWER(searchable_text) LIKE ?)"],
        args: [...params.args, like, like],
        orderBy: params.fallbackOrderBy,
        limit: params.limit,
      }),
    };
  }

  private selectTaskRows(params: {
    where: readonly string[];
    args: ReadonlyArray<string | number>;
    orderBy: string;
    limit: number | null;
    fullText?: boolean;
  }): { rows: TaskIndexRow[]; total: number } {
    const from = params.fullText
      ? "tasks JOIN tasks_search_fts ON tasks_search_fts.rowid = tasks.rowid"
      : "tasks";
    const whereClause = params.where.join(" AND ");
    const totalRow = this.getDatabase()
      .prepare(`SELECT COUNT(1) AS total FROM ${from} WHERE ${whereClause}`)
      .get(...params.args) as { total: number } | undefined;
    const listArgs: Array<string | number> = [...params.args];
    if (params.limit !== null) listArgs.push(params.limit);
    const columns = TASK_LIST_COLUMNS.map((column) =>
      params.fullText ? `tasks.${column} AS ${column}` : column,
    ).join(", ");
    const rows = this.getDatabase()
      .prepare(
        `SELECT ${columns} FROM ${from} WHERE ${whereClause}
        ORDER BY ${params.orderBy}${params.limit === null ? "" : " LIMIT ?"}`,
      )
      .all(...listArgs) as unknown as TaskIndexRow[];
    return { rows, total: totalRow?.total ?? 0 };
  }

  async createTaskGroup(params?: {
    title?: string;
    color?: OrvletTaskGroupColor;
  }): Promise<OrvletTaskGroup> {
    await this.ensureReady();
    const now = Date.now();
    const id = `task-group-${randomUUID()}`;
    const title = params?.title?.trim() || "New collection";
    const color = params?.color ?? DEFAULT_TASK_GROUP_COLOR;
    this.getDatabase()
      .prepare(
        `INSERT INTO task_groups (
          group_id,
          title,
          color,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, title, color, now, now);
    // New-built content must immediately enter the user rankings and be inserted at the top of the current mixed list;
    // cannot depend on created_at and have already sort_order Mixing, otherwise the two sets of coordinate levels differ will lead to the upgrade post-position shift.
    this.upsertGroupedTopOrder({
      nodeType: "group",
      nodeKey: id,
      sortOrder: this.getNextGroupedTopSortOrder(),
      now,
    });
    return {
      id,
      title,
      color,
      createdAt: now,
      updatedAt: now,
    };
  }

  /** A collection's one-line description (specs/project-classification.md); empty clears it. */
  async setTaskGroupDescription(params: {
    groupId: string;
    description: string;
  }): Promise<OrvletTaskGroup> {
    await this.ensureReady();
    assertUserEditableTaskGroup(params.groupId);
    const description = params.description.replace(/\s+/gu, " ").trim().slice(0, 200);
    const database = this.getDatabase();
    const result = database
      .prepare("UPDATE task_groups SET description = ?, updated_at = ? WHERE group_id = ?")
      .run(description || null, Date.now(), params.groupId);
    if (result.changes === 0) throw new Error("The collection does not exist.");
    const row = database
      .prepare(
        "SELECT group_id, title, color, description, created_at, updated_at FROM task_groups WHERE group_id = ?",
      )
      .get(params.groupId) as TaskGroupRow | undefined;
    if (!row) throw new Error("The collection could not be read after saving its description.");
    return rowToTaskGroup(row);
  }

  async renameTaskGroup(params: { groupId: string; title: string }): Promise<OrvletTaskGroup> {
    await this.ensureReady();
    assertUserEditableTaskGroup(params.groupId);
    const title = params.title.trim() || "New collection";
    const now = Date.now();
    const database = this.getDatabase();
    const result = database
      .prepare(
        `UPDATE task_groups
        SET title = ?, updated_at = ?
        WHERE group_id = ?`,
      )
      .run(title, now, params.groupId);
    if (result.changes === 0) {
      throw new Error("Task group No, no, no name can be repaired");
    }
    const row = database
      .prepare(
        `SELECT
          group_id,
          title,
          color,
          description,
          created_at,
          updated_at
        FROM task_groups
        WHERE group_id = ?`,
      )
      .get(params.groupId) as TaskGroupRow | undefined;
    if (!row) {
      throw new Error("Task group Read after failure");
    }
    return rowToTaskGroup(row);
  }

  async updateTaskGroupColor(params: {
    groupId: string;
    color: OrvletTaskGroupColor;
  }): Promise<OrvletTaskGroup> {
    await this.ensureReady();
    if (!isTaskGroupColor(params.color)) {
      throw new Error("Task group Color is ineffective");
    }
    const now = Date.now();
    const database = this.getDatabase();
    const result = database
      .prepare(
        `UPDATE task_groups
        SET color = ?, updated_at = ?
        WHERE group_id = ?`,
      )
      .run(params.color, now, params.groupId);
    if (result.changes === 0) {
      throw new Error("Task group Not available, cannot update the color");
    }
    const row = database
      .prepare(
        `SELECT
          group_id,
          title,
          color,
          description,
          created_at,
          updated_at
        FROM task_groups
        WHERE group_id = ?`,
      )
      .get(params.groupId) as TaskGroupRow | undefined;
    if (!row) {
      throw new Error("Task group Update Color After Reading Failure");
    }
    return rowToTaskGroup(row);
  }

  async deleteTaskGroup(params: { groupId: string }): Promise<void> {
    await this.ensureReady();
    assertUserEditableTaskGroup(params.groupId);
    const database = this.getDatabase();
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = database
        .prepare("DELETE FROM task_groups WHERE group_id = ?")
        .run(params.groupId);
      if (result.changes === 0) {
        throw new Error("Task group No, cannot be removed");
      }
      database
        .prepare(
          `DELETE FROM task_group_view_node_orders
          WHERE node_type = 'group' AND node_key = ?`,
        )
        .run(params.groupId);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Put a task in a collection (groupId) or take it out of its collection (null) without touching any other
   * membership or task row. Scheduled is read-only in both directions.
   */
  async setTaskGroupMembership(
    params: OrvletGroupedTaskRef & { groupId: string | null },
  ): Promise<void> {
    await this.ensureReadyForRead();
    const row = this.getTaskRow(params);
    if (!row || row.deleted === 1) {
      throw new Error("Task not found");
    }
    const database = this.getDatabase();
    const targetWorkspaceKey = workspaceKey(params);
    const current = database
      .prepare(
        `SELECT group_id, sort_order FROM task_group_members WHERE workspace_key = ? AND task_id = ?`,
      )
      .get(targetWorkspaceKey, params.taskId) as { group_id: string } | undefined;
    if (current?.group_id === params.groupId) {
      return;
    }
    if (current?.group_id === CRON_DEFAULT_GROUP_ID || params.groupId === CRON_DEFAULT_GROUP_ID) {
      throw new Error("The Scheduled collection is read-only");
    }
    const now = Date.now();
    database.exec("BEGIN IMMEDIATE");
    try {
      if (params.groupId === null) {
        database
          .prepare(`DELETE FROM task_group_members WHERE workspace_key = ? AND task_id = ?`)
          .run(targetWorkspaceKey, params.taskId);
      } else {
        const exists = database
          .prepare(`SELECT 1 AS found FROM task_groups WHERE group_id = ?`)
          .get(params.groupId);
        if (!exists) {
          throw new Error("Collection not found");
        }
        const minRow = database
          .prepare(
            `SELECT MIN(sort_order) AS min_sort_order FROM task_group_members WHERE group_id = ?`,
          )
          .get(params.groupId) as { min_sort_order: number | null } | undefined;
        const sortOrder =
          (minRow?.min_sort_order ?? GROUPED_TASK_ORDER_STEP) - GROUPED_TASK_ORDER_STEP;
        database
          .prepare(
            `INSERT INTO task_group_members (
              group_id, workspace_key, workspace_path, workspace_identity, task_id,
              sort_order, added_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(workspace_key, task_id) DO UPDATE SET
              group_id = excluded.group_id,
              sort_order = excluded.sort_order,
              added_at = excluded.added_at,
              updated_at = excluded.updated_at`,
          )
          .run(
            params.groupId,
            targetWorkspaceKey,
            row.workspace_path,
            row.workspace_identity,
            params.taskId,
            sortOrder,
            now,
            now,
            now,
          );
        database
          .prepare(
            `DELETE FROM task_group_view_node_orders WHERE node_type = 'task' AND node_key = ?`,
          )
          .run(taskOrderNodeKey(params));
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  private listProjectMirrorTaskGroupsReady(): OrvletProjectMirrorCollectionsPreview {
    const rows = this.getDatabase()
      .prepare(
        `SELECT
          b.workspace_key AS workspace_key,
          g.group_id AS group_id,
          g.title AS title,
          (SELECT COUNT(*) FROM task_group_members m WHERE m.group_id = g.group_id) AS member_count,
          (SELECT COUNT(*) FROM task_group_members m
            WHERE m.group_id = g.group_id AND m.workspace_key <> b.workspace_key) AS foreign_count
        FROM task_group_workspace_bootstraps b
        JOIN task_groups g ON g.group_id = b.group_id
        WHERE b.group_id IS NOT NULL
        ORDER BY g.title`,
      )
      .all() as Array<{
      workspace_key: string;
      group_id: string;
      title: string;
      member_count: number;
      foreign_count: number;
    }>;
    const collections = rows
      .filter((row) => row.foreign_count === 0 && row.group_id !== CRON_DEFAULT_GROUP_ID)
      .map((row) => ({
        id: row.group_id,
        title: row.title,
        workspaceKey: row.workspace_key,
        taskCount: row.member_count,
      }));
    return {
      collectionCount: collections.length,
      taskCount: collections.reduce((total, collection) => total + collection.taskCount, 0),
      collections,
    };
  }

  /** Collections that only mirror one project (created by the retired bootstrap), for the confirmation dialog. */
  async listProjectMirrorTaskGroups(): Promise<OrvletProjectMirrorCollectionsPreview> {
    await this.ensureReadyForRead();
    return this.listProjectMirrorTaskGroupsReady();
  }

  /**
   * User-confirmed cleanup: delete only the mirror collection rows. Their membership rows cascade and their
   * top-level order rows are removed; task rows and every other collection are untouched.
   */
  async removeProjectMirrorTaskGroups(): Promise<OrvletProjectMirrorCollectionsPreview> {
    await this.ensureReadyForRead();
    const database = this.getDatabase();
    database.exec("BEGIN IMMEDIATE");
    try {
      const preview = this.listProjectMirrorTaskGroupsReady();
      const deleteGroup = database.prepare(`DELETE FROM task_groups WHERE group_id = ?`);
      const deleteOrder = database.prepare(
        `DELETE FROM task_group_view_node_orders WHERE node_type = 'group' AND node_key = ?`,
      );
      const clearBootstrap = database.prepare(
        `UPDATE task_group_workspace_bootstraps SET group_id = NULL, updated_at = ? WHERE group_id = ?`,
      );
      const now = Date.now();
      for (const collection of preview.collections) {
        database.prepare(`DELETE FROM task_group_members WHERE group_id = ?`).run(collection.id);
        deleteGroup.run(collection.id);
        deleteOrder.run(collection.id);
        clearBootstrap.run(now, collection.id);
      }
      database.exec("COMMIT");
      return preview;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  async initializeGroupedTaskAtTop(params: OrvletGroupedTaskRef): Promise<boolean> {
    await this.ensureReadyForRead();
    return this.initializeGroupedTaskAtTopReady(params);
  }

  private initializeGroupedTaskAtTopReady(params: OrvletGroupedTaskRef): boolean {
    const row = this.getTaskRow(params);
    if (!row || row.deleted === 1 || row.archived === 1 || row.pinned === 1) {
      return false;
    }
    const database = this.getDatabase();
    const existingMember = database
      .prepare(
        `SELECT 1 AS found
        FROM task_group_members
        WHERE workspace_key = ? AND task_id = ?
        LIMIT 1`,
      )
      .get(workspaceKey(params), params.taskId) as { found: number } | undefined;
    const nodeKey = taskOrderNodeKey(params);
    const existingTopOrder = database
      .prepare(
        `SELECT 1 AS found
        FROM task_group_view_node_orders
        WHERE node_type = 'task' AND node_key = ?
        LIMIT 1`,
      )
      .get(nodeKey) as { found: number } | undefined;
    if (existingMember || existingTopOrder) {
      return false;
    }
    const now = Date.now();
    // session Viewable with the first title missing may be combined with triggering the full snapshot The source.
    // The upper layer order can only be initiated when the first appearance is made; repeated resource is the smallest when re-allocated sort_order,
    // Slowly completed old tasks will pass the new tasks created afterwards, making the final order depend on the period of completion.
    this.upsertGroupedTopOrder({
      nodeType: "task",
      nodeKey,
      sortOrder: this.getNextGroupedTopSortOrder(),
      now,
    });
    return true;
  }

  // The transition: grouped List of consumption is cut sessions-index + queryGroupedTaskViewStructure,
  // This method remains applyGroupedTaskViewOrder The package is recovered ( UI not to be accepted the package),
  // by applyGroupedTaskViewOrder Returning to the gathering and gathering.
  async queryGroupedTaskView(
    params: OrvletGroupedTaskViewQuery & { provider?: OrvletProvider },
  ): Promise<OrvletGroupedTaskView> {
    await this.ensureReadyForRead();
    const includeAllWorkspaces = params.includeAllWorkspaces === true;
    const requestedWorkspaceScopes = normalizeWorkspaceBootstrapScopes(params.workspaceScopes);
    const workspaceKeys = normalizeWorkspaceKeys(params.workspaceScopes);
    const activeTaskWhere = [
      "deleted = 0",
      "archived = 0",
      "pinned = 0",
      ...(includeAllWorkspaces
        ? []
        : [`workspace_key IN (${workspaceKeys.map(() => "?").join(", ")})`]),
    ];
    const activeTaskArgs: Array<string | number> = includeAllWorkspaces ? [] : [...workspaceKeys];
    if (params.provider) {
      // grouped and workspace All of Orvlet Agent the task-list entry point must share the old provider
      // The remaining filter range; otherwise history claude/codex/gemini The index will only be grouped In it out.
      appendOrvletAgentIndexedProviderFilter(activeTaskWhere, activeTaskArgs, params.provider);
    }
    const activeTasks =
      !includeAllWorkspaces && workspaceKeys.length === 0
        ? []
        : (this.getDatabase()
            .prepare(
              `SELECT
                workspace_key,
                workspace_path,
                workspace_identity,
                task_id,
                title,
                task_status,
                provider,
                mode,
                model,
                migration_source,
                forked_from_task_id,
                cron_automation_id,
                created_at,
                updated_at,
                unread_at,
                read_revision,
                last_user_message_at,
                pinned,
                archived,
                deleted,
                title_overridden,
                searchable_text,
                sealed_text,
                meta_json
              FROM tasks
              WHERE ${activeTaskWhere.join(" AND ")}`,
            )
            .all(...activeTaskArgs) as unknown as TaskIndexRow[]);
    const workspaceScopes = includeAllWorkspaces
      ? normalizeWorkspaceBootstrapScopes(
          activeTasks.map((row) => ({
            workspacePath: row.workspace_path,
            workspaceIdentity: row.workspace_identity ?? undefined,
          })),
        )
      : requestedWorkspaceScopes;
    this.bootstrapWorkspaceGroupsForActiveTasks({ scopes: workspaceScopes });
    const bootstrapRows = this.getDatabase()
      .prepare(
        `SELECT workspace_key, group_id
        FROM task_group_workspace_bootstraps
        WHERE group_id IS NOT NULL`,
      )
      .all() as unknown as TaskGroupWorkspaceBootstrapRow[];
    const bootstrapWorkspaceKeyByGroupId = new Map(
      bootstrapRows
        .filter((row) => row.group_id)
        .map((row) => [row.group_id as string, row.workspace_key]),
    );
    const visibleWorkspaceKeys = new Set(
      includeAllWorkspaces ? activeTasks.map((task) => task.workspace_key) : workspaceKeys,
    );
    const groupRows = this.getDatabase()
      .prepare(
        `SELECT
          group_id,
          title,
          color,
          description,
          created_at,
          updated_at
        FROM task_groups`,
      )
      .all() as unknown as TaskGroupRow[];
    const groups = groupRows
      .filter((row) => {
        const bootstrapWorkspaceKey = bootstrapWorkspaceKeyByGroupId.get(row.group_id);
        return !bootstrapWorkspaceKey || visibleWorkspaceKeys.has(bootstrapWorkspaceKey);
      })
      .map(rowToTaskGroup);
    const members = this.getDatabase()
      .prepare(
        `SELECT
          group_id,
          workspace_key,
          workspace_path,
          workspace_identity,
          task_id,
          sort_order,
          added_at,
          created_at,
          updated_at
        FROM task_group_members`,
      )
      .all() as unknown as TaskGroupMemberRow[];
    const orderRows = this.getDatabase()
      .prepare(
        `SELECT
          node_type,
          node_key,
          sort_order,
          created_at,
          updated_at
        FROM task_group_view_node_orders`,
      )
      .all() as unknown as TaskGroupViewNodeOrderRow[];
    const orderByNodeKey = new Map(
      orderRows.map((row) => [`${row.node_type}:${row.node_key}`, row]),
    );
    const memberByTaskKey = new Map(
      members.map((member) => [`${member.workspace_key}\u0000${member.task_id}`, member]),
    );
    const membersByGroupId = new Map<string, TaskGroupMemberRow[]>();
    for (const member of members) {
      const groupMembers = membersByGroupId.get(member.group_id) ?? [];
      groupMembers.push(member);
      membersByGroupId.set(member.group_id, groupMembers);
    }

    const activeTaskByKey = new Map(
      activeTasks.map((row) => [
        `${row.workspace_key}\u0000${row.task_id}`,
        rowToTaskListItem(row, null),
      ]),
    );
    const groupedVisibleTaskKeys = new Set<string>();
    const nodes: OrvletGroupedTaskViewNode[] = groups.map((group) => {
      const groupTasks = (membersByGroupId.get(group.id) ?? [])
        .map((member) => activeTaskByKey.get(`${member.workspace_key}\u0000${member.task_id}`))
        .filter((task): task is OrvletTaskListItem => Boolean(task));
      if (group.id === CRON_DEFAULT_GROUP_ID) {
        // cron The system grouping does not go to user manual order, fixed to display the latest results according to the time created.
        groupTasks.sort(compareCronGroupTasks);
      } else {
        this.normalizeGroupMemberOrders(group.id, groupTasks, memberByTaskKey);
        groupTasks.sort((left, right) => compareGroupTasks(left, right, memberByTaskKey));
      }
      for (const task of groupTasks) {
        groupedVisibleTaskKeys.add(taskNodeKey(task));
      }
      const order = orderByNodeKey.get(`group:${group.id}`);
      return {
        type: "group",
        group,
        tasks: groupTasks,
        ...(order ? { sortOrder: order.sort_order } : {}),
      };
    });

    for (const task of activeTaskByKey.values()) {
      const key = taskNodeKey(task);
      if (memberByTaskKey.has(key) || groupedVisibleTaskKeys.has(key)) {
        continue;
      }
      const order = orderByNodeKey.get(`task:${taskOrderNodeKey(task)}`);
      nodes.push({
        type: "task",
        task,
        ...(order ? { sortOrder: order.sort_order } : {}),
      });
    }

    // At the first query, the current visible top nodes are all completed in user rankings, then display only recognized sort_order.
    this.normalizeGroupedTopNodeOrders(nodes, orderByNodeKey);
    nodes.sort(compareGroupedNodes);
    return { nodes };
  }

  /**
   * grouped The original structure read (no) join tasks Table and No bootstrap / normalize to write back).
   * The task is changed sessions-index Provide, client join; Only back here group / member / Top three tables.
   * Visibility group queryGroupedTaskView and the way: bootstrap workspace group Only in it workspace to see.
   */
  async queryGroupedTaskViewStructure(params: {
    workspaceScopes: Array<{ workspacePath: string; workspaceIdentity?: string }>;
  }): Promise<OrvletGroupedTaskViewStructure> {
    await this.ensureReadyForRead();
    const visibleWorkspaceKeys = new Set(normalizeWorkspaceKeys(params.workspaceScopes));
    const bootstrapRows = this.getDatabase()
      .prepare(
        `SELECT workspace_key, group_id
        FROM task_group_workspace_bootstraps
        WHERE group_id IS NOT NULL`,
      )
      .all() as unknown as TaskGroupWorkspaceBootstrapRow[];
    const bootstrapWorkspaceKeyByGroupId = new Map(
      bootstrapRows
        .filter((row) => row.group_id)
        .map((row) => [row.group_id as string, row.workspace_key]),
    );
    const groupRows = this.getDatabase()
      .prepare(
        `SELECT
          group_id,
          title,
          color,
          description,
          created_at,
          updated_at
        FROM task_groups`,
      )
      .all() as unknown as TaskGroupRow[];
    const groups = groupRows
      .filter((row) => {
        const bootstrapWorkspaceKey = bootstrapWorkspaceKeyByGroupId.get(row.group_id);
        return !bootstrapWorkspaceKey || visibleWorkspaceKeys.has(bootstrapWorkspaceKey);
      })
      .map(rowToTaskGroup);
    const memberRows = this.getDatabase()
      .prepare(
        `SELECT
          group_id,
          workspace_key,
          workspace_path,
          workspace_identity,
          task_id,
          sort_order,
          added_at,
          created_at,
          updated_at
        FROM task_group_members`,
      )
      .all() as unknown as TaskGroupMemberRow[];
    const members: OrvletGroupedTaskViewStructureMember[] = memberRows.map((row) => ({
      groupId: row.group_id,
      workspaceKey: row.workspace_key,
      workspacePath: row.workspace_path,
      ...(row.workspace_identity ? { workspaceIdentity: row.workspace_identity } : {}),
      taskId: row.task_id,
      sortOrder: row.sort_order,
      addedAt: row.added_at,
    }));
    const orderRows = this.getDatabase()
      .prepare(
        `SELECT
          node_type,
          node_key,
          sort_order,
          created_at,
          updated_at
        FROM task_group_view_node_orders`,
      )
      .all() as unknown as TaskGroupViewNodeOrderRow[];
    const topLevelOrders: OrvletGroupedTaskViewStructureTopOrder[] = [];
    for (const row of orderRows) {
      if (row.node_type === "group") {
        topLevelOrders.push({
          type: "group",
          groupId: row.node_key,
          sortOrder: row.sort_order,
        });
        continue;
      }
      // task node_key = JSON.stringify([workspaceKey, taskId])(NUL Separated in sqlite TEXT It will be cut down).
      try {
        const parsed = JSON.parse(row.node_key) as unknown;
        if (
          Array.isArray(parsed) &&
          typeof parsed[0] === "string" &&
          typeof parsed[1] === "string"
        ) {
          topLevelOrders.push({
            type: "task",
            workspaceKey: parsed[0],
            taskId: parsed[1],
            sortOrder: row.sort_order,
          });
        }
      } catch {
        // History is dirty node_key The client will be pushed createdAt Repair the memory order, not to collapse.
      }
    }
    const visibleGroupIds = new Set(groups.map((group) => group.id));
    const groupParents = (
      this.getDatabase().prepare("SELECT group_id, parent_group_id FROM task_group_parents ORDER BY group_id").all() as Array<{ group_id: string; parent_group_id: string }>
    )
      .filter((row) => visibleGroupIds.has(row.group_id) && visibleGroupIds.has(row.parent_group_id))
      .map((row) => ({ groupId: row.group_id, parentGroupId: row.parent_group_id }));
    return { groups, members, topLevelOrders, groupParents };
  }

  /**
   * Puts a collection inside another one, or back at the top level (`parentGroupId: null`). One level only: a collection
   * that has a parent cannot have children and a parent cannot have a parent; neither side may be the system Scheduled
   * collection; a collection is never its own parent (specs/nested-collections.md).
   */
  async setTaskGroupParent(params: { groupId: string; parentGroupId: string | null }): Promise<{ groupId: string; parentGroupId: string | null }> {
    await this.ensureReady();
    assertUserEditableTaskGroup(params.groupId);
    const database = this.getDatabase();
    const exists = (id: string) => database.prepare("SELECT 1 AS found FROM task_groups WHERE group_id = ?").get(id) !== undefined;
    if (!exists(params.groupId)) throw new Error("That collection no longer exists.");
    if (params.parentGroupId === null) {
      database.prepare("DELETE FROM task_group_parents WHERE group_id = ?").run(params.groupId);
      return { groupId: params.groupId, parentGroupId: null };
    }
    if (params.parentGroupId === params.groupId) throw new Error("A collection cannot be inside itself.");
    assertUserEditableTaskGroup(params.parentGroupId);
    if (!exists(params.parentGroupId)) throw new Error("The collection to put it in no longer exists.");
    const parentHasParent = database.prepare("SELECT 1 AS found FROM task_group_parents WHERE group_id = ?").get(params.parentGroupId) !== undefined;
    if (parentHasParent) throw new Error("Collections nest one level only: that collection is already inside another one.");
    const hasChildren = database.prepare("SELECT 1 AS found FROM task_group_parents WHERE parent_group_id = ?").get(params.groupId) !== undefined;
    if (hasChildren) throw new Error("Collections nest one level only: this collection already holds other collections.");
    database
      .prepare(
        `INSERT INTO task_group_parents (group_id, parent_group_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(group_id) DO UPDATE SET parent_group_id = excluded.parent_group_id, updated_at = excluded.updated_at`,
      )
      .run(params.groupId, params.parentGroupId, Date.now());
    return { groupId: params.groupId, parentGroupId: params.parentGroupId };
  }

  async applyGroupedTaskViewOrder(
    params: OrvletGroupedTaskViewOrderInput & { provider?: OrvletProvider },
  ): Promise<OrvletGroupedTaskView> {
    await this.ensureReadyForRead();
    const workspaceKeys = new Set(normalizeWorkspaceKeys(params.workspaceScopes));
    const now = Date.now();
    const database = this.getDatabase();

    const groupIds = new Set(
      (
        database.prepare("SELECT group_id FROM task_groups").all() as Array<{
          group_id: string;
        }>
      ).map((row) => row.group_id),
    );
    const validateTaskRef = (task: OrvletGroupedTaskRef): string | null => {
      const key = workspaceKey(task);
      if (!workspaceKeys.has(key)) {
        throw new Error("Grouped task order Includes the current scope outside of task");
      }
      const row = this.getTaskRow(task);
      if (!row || row.deleted === 1 || row.archived === 1 || row.pinned === 1) {
        throw new Error("Grouped task order Included invisible task");
      }
      if (params.provider && row.provider !== params.provider) {
        // Grouped orders stored before the provider filter existed may still reference old gemini/codex/claude tasks.
        // A provider-filtered Orvlet agent view shows only its own tasks; references to other providers are skipped as invisible legacy data.
        return null;
      }
      return key;
    };

    // Scheduled is read-only: its members keep their membership, and only tasks created by an automation
    // may be placed in it. Anything else in the submitted order is ignored rather than moved.
    const scheduledMemberKeys = new Set(
      (
        database
          .prepare(`SELECT workspace_key, task_id FROM task_group_members WHERE group_id = ?`)
          .all(CRON_DEFAULT_GROUP_ID) as Array<{ workspace_key: string; task_id: string }>
      ).map((row) => `${row.workspace_key}\u0000${row.task_id}`),
    );
    const topLevelTaskKeys = new Set<string>();
    const groupedTaskKeys = new Set<string>();
    const visibleTopLevelNodes: OrvletGroupedTaskViewTopLevelNodeRef[] = [];
    const visibleGroups: Array<{ groupId: string; taskRefs: OrvletGroupedTaskRef[] }> = [];
    for (const node of params.topLevelNodes) {
      if (node.type === "group") {
        if (!groupIds.has(node.groupId)) {
          throw new Error("Grouped task order containing that does not exist group");
        }
        visibleTopLevelNodes.push(node);
        continue;
      }
      const workspaceKey = validateTaskRef(node.task);
      if (!workspaceKey) {
        continue;
      }
      const key = `${workspaceKey}\u0000${node.task.taskId}`;
      if (scheduledMemberKeys.has(key)) {
        continue;
      }
      topLevelTaskKeys.add(key);
      visibleTopLevelNodes.push(node);
    }
    for (const group of params.groups) {
      if (!groupIds.has(group.groupId)) {
        throw new Error("Grouped task order containing that does not exist group");
      }
      const visibleTaskRefs: OrvletGroupedTaskRef[] = [];
      for (const taskRef of group.taskRefs) {
        const workspaceKey = validateTaskRef(taskRef);
        if (!workspaceKey) {
          continue;
        }
        const key = `${workspaceKey}\u0000${taskRef.taskId}`;
        const isScheduledGroup = group.groupId === CRON_DEFAULT_GROUP_ID;
        if (
          isScheduledGroup
            ? !this.getTaskRow(taskRef)?.cron_automation_id
            : scheduledMemberKeys.has(key)
        ) {
          continue;
        }
        if (groupedTaskKeys.has(key)) {
          throw new Error("Grouped task order cannot be the same task enter several group");
        }
        groupedTaskKeys.add(key);
        visibleTaskRefs.push(taskRef);
      }
      visibleGroups.push({ groupId: group.groupId, taskRefs: visibleTaskRefs });
    }

    const scopedTaskOrderKeys =
      workspaceKeys.size === 0
        ? []
        : (
            database
              .prepare(
                `SELECT workspace_key, task_id
              FROM tasks
              WHERE workspace_key IN (${[...workspaceKeys].map(() => "?").join(", ")})`,
              )
              .all(...workspaceKeys) as Array<{
              workspace_key: string;
              task_id: string;
            }>
          ).map((row) => `${row.workspace_key}\u0000${row.task_id}`);

    database.exec("BEGIN IMMEDIATE");
    try {
      const markWorkspaceBootstrapDisabled = database.prepare(
        `INSERT INTO task_group_workspace_bootstraps (
          workspace_key,
          group_id,
          created_at,
          updated_at
        ) VALUES (?, NULL, ?, ?)
        ON CONFLICT(workspace_key) DO UPDATE SET
          updated_at = excluded.updated_at`,
      );
      // Users are clearly saved grouped After ordering, the subsequent query can no longer be carried out workspace Automatic initialization.
      // Write the whole here marker, Avoid the new workspace After the emergence, the migration workspace group to initiate.
      markWorkspaceBootstrapDisabled.run(GROUPED_WORKSPACE_BOOTSTRAP_ONCE_KEY, now, now);
      const deleteMembership = database.prepare(
        `DELETE FROM task_group_members
        WHERE workspace_key = ? AND task_id = ?`,
      );
      const upsertMembership = database.prepare(
        `INSERT INTO task_group_members (
          group_id,
          workspace_key,
          workspace_path,
          workspace_identity,
          task_id,
          sort_order,
          added_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_key, task_id) DO UPDATE SET
          group_id = excluded.group_id,
          workspace_path = excluded.workspace_path,
          workspace_identity = excluded.workspace_identity,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at`,
      );
      for (const key of topLevelTaskKeys) {
        const [targetWorkspaceKey, taskId] = key.split("\u0000");
        if (!targetWorkspaceKey || !taskId) {
          throw new Error("Grouped task order The top task key illegal");
        }
        deleteMembership.run(targetWorkspaceKey, taskId);
      }
      for (const group of visibleGroups) {
        group.taskRefs.forEach((taskRef, index) => {
          const targetWorkspaceKey = workspaceKey(taskRef);
          upsertMembership.run(
            group.groupId,
            targetWorkspaceKey,
            taskRef.workspacePath,
            taskRef.workspaceIdentity ?? null,
            taskRef.taskId,
            (index + 1) * GROUPED_TASK_ORDER_STEP,
            now,
            now,
            now,
          );
        });
      }

      // Once submitted the final order, avoiding the menu/The draft/Cancellation of the group grouped View changes leave part in writing.
      database.prepare("DELETE FROM task_group_view_node_orders WHERE node_type = 'group'").run();
      const deleteTaskOrder = database.prepare(
        `DELETE FROM task_group_view_node_orders
        WHERE node_type = 'task' AND (node_key = ? OR node_key = ?)`,
      );
      // Clean up the current workspace scope in task Distance or distance/not opened workspace the mixed-order position would be accidentally deleted by this change.
      for (const nodeKey of scopedTaskOrderKeys) {
        const [targetWorkspaceKey, taskId] = nodeKey.split("\u0000");
        if (!targetWorkspaceKey || !taskId) {
          continue;
        }
        deleteTaskOrder.run(JSON.stringify([targetWorkspaceKey, taskId]), targetWorkspaceKey);
      }
      const insertOrder = database.prepare(
        `INSERT INTO task_group_view_node_orders (
          node_type,
          node_key,
          sort_order,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?)`,
      );
      visibleTopLevelNodes.forEach((node, index) => {
        const nodeType = node.type;
        const nodeKey = node.type === "group" ? node.groupId : taskOrderNodeKey(node.task);
        insertOrder.run(nodeType, nodeKey, (index + 1) * GROUPED_TASK_ORDER_STEP, now, now);
      });
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }

    return this.queryGroupedTaskView({
      workspaceScopes: params.workspaceScopes,
      provider: params.provider,
    });
  }

  async getTaskMeta(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    /** Only return rows eligible for the cross-session inbox, using the Host index columns. */
    forCrossSessionInbox?: boolean;
  }): Promise<OrvletTaskMeta | null> {
    await this.ensureReadyForRead();
    const row = this.getTaskRow(params);
    if (!row || row.deleted === 1 ||
        (params.forCrossSessionInbox && (row.archived !== 0 || row.provider !== ORVLET_AGENT_PROVIDER))) {
      return null;
    }
    return rowToMeta(row);
  }

  async getCrossSessionMessagePolicy(
    params: TaskAnnotationScope,
  ): Promise<CrossSessionInboundPolicy> {
    await this.ensureReadyForRead();
    const key = workspaceKey(params);
    const database = this.getDatabase();
    const task = database
      .prepare(
        `SELECT 1 FROM tasks
         WHERE workspace_key = ? AND task_id = ? AND provider = ? AND archived = 0 AND deleted = 0`,
      )
      .get(key, params.taskId, ORVLET_AGENT_PROVIDER);
    if (!task) throw new Error("This task is no longer available in its workspace.");
    const row = database
      .prepare(
        `SELECT policy FROM task_cross_session_message_policy
         WHERE workspace_key = ? AND task_id = ?`,
      )
      .get(key, params.taskId) as { policy?: unknown } | undefined;
    return row?.policy === "accept" || row?.policy === "refuse" || row?.policy === "hold"
      ? row.policy
      : "hold";
  }

  async isLiveCrossSessionMessageRoute(
    params: Omit<TaskAnnotationScope, "taskId"> & { fromTaskId: string; toTaskId: string },
  ): Promise<boolean> {
    await this.ensureReadyForRead();
    if (params.fromTaskId === params.toTaskId) return false;
    const key = workspaceKey(params);
    return Boolean(
      this.getDatabase()
        .prepare(
          `SELECT 1 FROM tasks AS target
           JOIN tasks AS sender ON sender.workspace_key = target.workspace_key AND sender.task_id = ?
           WHERE target.workspace_key = ? AND target.task_id = ?
             AND target.provider = ? AND sender.provider = ?
             AND target.archived = 0 AND target.deleted = 0
             AND sender.archived = 0 AND sender.deleted = 0`,
        )
        .get(params.fromTaskId, key, params.toTaskId, ORVLET_AGENT_PROVIDER, ORVLET_AGENT_PROVIDER),
    );
  }

  async isLiveCrossSessionTask(params: TaskAnnotationScope): Promise<boolean> {
    await this.ensureReadyForRead();
    return Boolean(
      this.getDatabase()
        .prepare(
          `SELECT 1 FROM tasks
           WHERE workspace_key = ? AND task_id = ? AND provider = ? AND archived = 0 AND deleted = 0`,
        )
        .get(workspaceKey(params), params.taskId, ORVLET_AGENT_PROVIDER),
    );
  }

  async setCrossSessionMessagePolicy(
    params: TaskAnnotationScope & { policy: CrossSessionInboundPolicy },
  ): Promise<void> {
    await this.ensureReadyForRead();
    const key = workspaceKey(params);
    const database = this.getDatabase();
    const now = Date.now();
    database.exec("BEGIN IMMEDIATE");
    try {
      const task = database
        .prepare(
          `SELECT 1 FROM tasks
           WHERE workspace_key = ? AND task_id = ? AND provider = ? AND archived = 0 AND deleted = 0`,
        )
        .get(key, params.taskId, ORVLET_AGENT_PROVIDER);
      if (!task) throw new Error("This task is no longer available in its workspace.");
      database
        .prepare(
          `INSERT INTO task_cross_session_message_policy (workspace_key, task_id, policy, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(workspace_key, task_id) DO UPDATE SET
             policy = excluded.policy, updated_at = excluded.updated_at`,
        )
        .run(key, params.taskId, params.policy, now);
      database.exec("COMMIT");
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  }

  async receiveCrossSessionMessage(
    params: TaskAnnotationScope & {
      fromTaskId: string;
      fromTaskTitle?: string;
      messageId: string;
      content: string;
      createdAt: number;
    },
  ): Promise<{
    state: CrossSessionMessageState | "stale_target" | "inbox_full" | "message_id_conflict";
    payload?: CrossSessionMessagePayload;
  }> {
    if (params.taskId === params.fromTaskId) return { state: "stale_target" };
    if (!params.messageId.trim() || params.messageId.length > 256)
      throw new Error("A valid task message id is required.");
    if (!params.content.trim() || params.content.length > CROSS_SESSION_MESSAGE_LIMIT)
      throw new Error("The task message is empty or exceeds the message limit.");
    if (!Number.isSafeInteger(params.createdAt) || params.createdAt < 0)
      throw new Error("A valid task message timestamp is required.");

    await this.ensureReadyForRead();
    const key = workspaceKey(params);
    const database = this.getDatabase();
    const now = Date.now();
    const payload: CrossSessionMessagePayload = {
      fromTaskId: params.fromTaskId,
      ...(params.fromTaskTitle ? { fromTaskTitle: params.fromTaskTitle.slice(0, 200) } : {}),
      content: params.content,
    };
    let result: {
      state: CrossSessionMessageState | "stale_target" | "inbox_full" | "message_id_conflict";
      payload?: CrossSessionMessagePayload;
    } = { state: "stale_target" };

    database.exec("BEGIN IMMEDIATE");
    try {
      const target = database
        .prepare(
          `SELECT tasks.archived, tasks.deleted
           FROM tasks
           JOIN tasks AS sender ON sender.workspace_key = tasks.workspace_key AND sender.task_id = ?
           WHERE tasks.workspace_key = ? AND tasks.task_id = ?
             AND tasks.provider = ? AND sender.provider = ?
             AND sender.archived = 0 AND sender.deleted = 0`,
        )
        .get(params.fromTaskId, key, params.taskId, ORVLET_AGENT_PROVIDER, ORVLET_AGENT_PROVIDER) as
        | { archived: number; deleted: number }
        | undefined;
      if (!target || target.archived !== 0 || target.deleted !== 0) {
        result = { state: "stale_target" };
      } else {
        const existing = database
          .prepare(
            `SELECT from_task_id, state, payload, created_at
             FROM task_cross_session_messages
             WHERE workspace_key = ? AND task_id = ? AND message_id = ?`,
          )
          .get(key, params.taskId, params.messageId) as
          | {
              from_task_id: string;
              state: CrossSessionMessageState;
              payload: string | Uint8Array | null;
              created_at: number;
            }
          | undefined;
        if (existing) {
          if (existing.from_task_id !== params.fromTaskId) {
            result = { state: "message_id_conflict" };
          } else if (existing.payload) {
            const existingPayload = openCrossSessionMessagePayload(
              key,
              params.taskId,
              params.messageId,
              existing.payload,
            );
            result =
              existingPayload.fromTaskId !== payload.fromTaskId ||
              existingPayload.content !== payload.content
                ? { state: "message_id_conflict" }
                : {
                    state: existing.state,
                    ...(existing.state === "dispatch_pending" ? { payload: existingPayload } : {}),
                  };
          } else {
            result = { state: existing.state };
          }
        } else {
          const policyRow = database
            .prepare(
              `SELECT policy FROM task_cross_session_message_policy
               WHERE workspace_key = ? AND task_id = ?`,
            )
            .get(key, params.taskId) as { policy?: unknown } | undefined;
          const policy: CrossSessionInboundPolicy =
            policyRow?.policy === "accept" ||
            policyRow?.policy === "refuse" ||
            policyRow?.policy === "hold"
              ? policyRow.policy
              : "hold";
          const state: CrossSessionMessageState =
            policy === "accept" ? "dispatch_pending" : policy === "hold" ? "held" : "refused";
          if (state === "held") {
            const pendingCount = database
              .prepare(
                `SELECT COUNT(*) AS count FROM task_cross_session_messages
                 WHERE workspace_key = ? AND task_id = ? AND state = 'held'`,
              )
              .get(key, params.taskId) as { count: number };
            if (pendingCount.count >= CROSS_SESSION_INBOX_LIMIT) {
              result = { state: "inbox_full" };
              database.exec("COMMIT");
              return result;
            }
          }
          const storedPayload =
            state === "refused"
              ? null
              : sealCrossSessionMessagePayload(
                  database,
                  key,
                  params.taskId,
                  params.messageId,
                  payload,
                );
          database
            .prepare(
              `INSERT INTO task_cross_session_messages (
                 workspace_key, task_id, message_id, from_task_id, state, payload, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              key,
              params.taskId,
              params.messageId,
              params.fromTaskId,
              state,
              storedPayload,
              params.createdAt,
              now,
            );
          result = { state, ...(state === "dispatch_pending" ? { payload } : {}) };
        }
      }
      database.exec("COMMIT");
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
    return result;
  }

  async listPendingCrossSessionMessages(
    params: TaskAnnotationScope & { limit?: number },
  ): Promise<CrossSessionPendingMessage[]> {
    await this.ensureReadyForRead();
    const key = workspaceKey(params);
    const database = this.getDatabase();
    const task = database
      .prepare(
        `SELECT 1 FROM tasks
         WHERE workspace_key = ? AND task_id = ? AND provider = ? AND archived = 0 AND deleted = 0`,
      )
      .get(key, params.taskId, ORVLET_AGENT_PROVIDER);
    if (!task) throw new Error("This task is no longer available in its workspace.");
    const limit = Math.max(
      1,
      Math.min(CROSS_SESSION_INBOX_LIMIT, Math.trunc(params.limit ?? CROSS_SESSION_INBOX_LIMIT)),
    );
    const rows = database
      .prepare(
        `SELECT message_id, payload, created_at
         FROM task_cross_session_messages
         WHERE workspace_key = ? AND task_id = ? AND state = 'held' AND payload IS NOT NULL
         ORDER BY created_at ASC, message_id ASC
         LIMIT ?`,
      )
      .all(key, params.taskId, limit) as Array<{
      message_id: string;
      payload: string | Uint8Array;
      created_at: number;
    }>;
    return rows.map((row) => ({
      messageId: row.message_id,
      ...openCrossSessionMessagePayload(key, params.taskId, row.message_id, row.payload),
      createdAt: row.created_at,
    }));
  }

  async resolvePendingCrossSessionMessage(
    params: TaskAnnotationScope & {
      messageId: string;
      decision: "accept" | "refuse";
      expectedFromTaskId: string;
      expectedContent: string;
    },
  ): Promise<{
    state:
      | "dispatch_pending"
      | "dispatched"
      | "refused"
      | "not_found"
      | "stale_target"
      | "preview_mismatch";
    payload?: CrossSessionMessagePayload;
  }> {
    await this.ensureReadyForRead();
    const key = workspaceKey(params);
    const database = this.getDatabase();
    const now = Date.now();
    let result: {
      state:
        | "dispatch_pending"
        | "dispatched"
        | "refused"
        | "not_found"
        | "stale_target"
        | "preview_mismatch";
      payload?: CrossSessionMessagePayload;
    } = { state: "not_found" };
    database.exec("BEGIN IMMEDIATE");
    try {
      const task = database
        .prepare(
          `SELECT 1 FROM tasks
           WHERE workspace_key = ? AND task_id = ? AND provider = ? AND archived = 0 AND deleted = 0`,
        )
        .get(key, params.taskId, ORVLET_AGENT_PROVIDER);
      if (!task) {
        result = { state: "stale_target" };
      } else {
        const row = database
          .prepare(
            `SELECT from_task_id, state, payload
             FROM task_cross_session_messages
             WHERE workspace_key = ? AND task_id = ? AND message_id = ?`,
          )
          .get(key, params.taskId, params.messageId) as
          | {
              from_task_id: string;
              state: CrossSessionMessageState;
              payload: string | Uint8Array | null;
            }
          | undefined;
        if (row?.state === "dispatched") result = { state: "dispatched" };
        else if (row?.state === "refused") result = { state: "refused" };
        else if (!row || !row.payload) result = { state: "not_found" };
        else {
          const payload = openCrossSessionMessagePayload(
            key,
            params.taskId,
            params.messageId,
            row.payload,
          );
          if (
            row.from_task_id !== params.expectedFromTaskId ||
            payload.content !== params.expectedContent
          ) {
            result = { state: "preview_mismatch" };
          } else if (row.state === "held" && params.decision === "refuse") {
            database
              .prepare(
                `UPDATE task_cross_session_messages SET state = 'refused', payload = NULL, updated_at = ?
                 WHERE workspace_key = ? AND task_id = ? AND message_id = ? AND state = 'held'`,
              )
              .run(now, key, params.taskId, params.messageId);
            result = { state: "refused" };
          } else if (row.state === "held") {
            database
              .prepare(
                `UPDATE task_cross_session_messages SET state = 'dispatch_pending', updated_at = ?
                 WHERE workspace_key = ? AND task_id = ? AND message_id = ? AND state = 'held'`,
              )
              .run(now, key, params.taskId, params.messageId);
            result = { state: "dispatch_pending", payload };
          } else if (row.state === "dispatch_pending") {
            result = { state: "dispatch_pending", payload };
          }
        }
      }
      database.exec("COMMIT");
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
    return result;
  }

  async completeCrossSessionMessageDispatch(
    params: TaskAnnotationScope & {
      messageId: string;
    },
  ): Promise<void> {
    await this.ensureReady();
    const key = workspaceKey(params);
    const database = this.getDatabase();
    const now = Date.now();
    database.exec("BEGIN IMMEDIATE");
    try {
      database
        .prepare(
          `UPDATE task_cross_session_messages
           SET state = 'dispatched', payload = NULL, updated_at = ?
           WHERE workspace_key = ? AND task_id = ? AND message_id = ? AND state = 'dispatch_pending'`,
        )
        .run(now, key, params.taskId, params.messageId);
      database
        .prepare(
          `DELETE FROM task_cross_session_messages
           WHERE workspace_key = ? AND task_id = ?
             AND state IN ('dispatched', 'refused') AND updated_at < ?`,
        )
        .run(key, params.taskId, now - CROSS_SESSION_RECEIPT_MAX_AGE_MS);
      database.exec("COMMIT");
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  }

  async refuseCrossSessionMessageDispatch(
    params: TaskAnnotationScope & {
      messageId: string;
    },
  ): Promise<void> {
    await this.ensureReady();
    const key = workspaceKey(params);
    this.getDatabase()
      .prepare(
        `UPDATE task_cross_session_messages
         SET state = 'refused', payload = NULL, updated_at = ?
         WHERE workspace_key = ? AND task_id = ? AND message_id = ? AND state = 'dispatch_pending'`,
      )
      .run(Date.now(), key, params.taskId, params.messageId);
  }
}
