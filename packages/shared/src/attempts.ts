// Best-of-N attempt sets (specs/attempts.md): the wire types between the UI and the Local Host,
// request validation, the attempt memory gate and set-status derivation. Pure.
import {
  ATTEMPT_BOOST_ACTIVE_CHECK_STATUSES,
  validateBoostRequest,
  type AttemptCheckRank,
  type AttemptCheckedChange,
  type BoostAttemptCheckStatus,
  type BoostCheckResult,
  type BoostRequest,
  type BoostState,
} from "./boost.js";
import type { AttemptJudgeState } from "./compare-judge.js";
import type { ModelSelection } from "./model-selection.js";
import type { TaskWalkthrough } from "./task-walkthrough.js";

export const ATTEMPT_MIN_COUNT = 2;
export const ATTEMPT_MAX_COUNT = 4;
export const ATTEMPT_MAX_PROMPT_CHARS = 100_000;
export const ATTEMPT_MAX_TITLE_CHARS = 80;
/** The final answer shown per attempt in the compare view; longer text is cut and marked (row 2702). */
export const ATTEMPT_COMPARE_ANSWER_MAX_CHARS = 20_000;
/** The unified patch shown per attempt in the compare view; a larger patch is cut and marked (row 2702). */
export const ATTEMPT_COMPARE_PATCH_MAX_CHARS = 200_000;

export type AttemptStatus =
  | "creating"
  | "queued"
  | "waiting-for-memory"
  | "waiting-for-slot"
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "unknown"
  | "applied"
  | "removed";

export type AttemptSetStatus = "running" | "ready" | "applied" | "closed";

export const ATTEMPT_ACTIVE_STATUSES: readonly AttemptStatus[] = [
  "creating",
  "queued",
  "waiting-for-memory",
  "waiting-for-slot",
  "running",
];

/** Statuses of an attempt that has not started its turn yet. */
export const ATTEMPT_WAITING_STATUSES: readonly AttemptStatus[] = [
  "creating",
  "queued",
  "waiting-for-memory",
  "waiting-for-slot",
];

export const ATTEMPT_STATUS_LABELS: Readonly<Record<AttemptStatus, string>> = {
  creating: "Creating",
  queued: "Queued",
  "waiting-for-memory": "Waiting for memory",
  "waiting-for-slot": "Waiting for a free slot",
  running: "Running",
  completed: "Finished",
  failed: "Failed",
  stopped: "Stopped",
  unknown: "Unknown",
  applied: "Applied",
  removed: "Removed",
};

export interface AttemptSpec {
  modelSelection?: ModelSelection;
  /** Main-agent profile id (specs/agent-profiles.md); absent means Default. */
  agentProfile?: string;
}

export interface AttemptWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** Permission modes an attempt set may start in; Full access is never offered for attempts. */
export type AttemptTaskMode = "build" | "edit";

export interface CreateAttemptSetRequest extends AttemptWorkspaceRef {
  prompt: string;
  title?: string;
  attempts: AttemptSpec[];
  /** `build` (Ask before changes, the default) or `edit` (Edit automatically). */
  mode?: AttemptTaskMode;
  /** /boost (specs/multi-agent-commands.md): checks after each attempt and a comparing review. */
  boost?: BoostRequest;
}

/** The validated create request: a boost request becomes its stored state. */
export interface ValidatedCreateAttemptSetRequest extends Omit<CreateAttemptSetRequest, "boost"> {
  boost?: BoostState;
}

export interface AttemptSnapshot {
  attemptId: string;
  /** 1-based position in the set. */
  index: number;
  status: AttemptStatus;
  modelSelection?: ModelSelection;
  agentProfile?: string;
  /** True when the model is served from this Mac (memory-gated). */
  local?: boolean;
  taskId?: string;
  worktreePath?: string;
  branch?: string;
  baseCommit?: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  /** Boost sets: whether this attempt's checks are pending, running or done. */
  checkStatus?: BoostAttemptCheckStatus;
  /** Boost sets: the result of each check, in order. */
  checks?: BoostCheckResult[];
  /** Boost sets: the attempt's change when its checks ran (row 1710). */
  checkedChange?: AttemptCheckedChange;
}

export interface AttemptApplyRecord {
  attemptId: string;
  status: "applied" | "conflict";
  conflictedPaths: string[];
  appliedAt: number;
}

export interface AttemptSetSnapshot extends AttemptWorkspaceRef {
  version: 1;
  setId: string;
  title: string;
  prompt: string;
  /** `workspaceIdentity?.trim() || workspacePath` of the project the set was started in. */
  projectKey: string;
  status: AttemptSetStatus;
  attempts: AttemptSnapshot[];
  mode?: AttemptTaskMode;
  createdAt: number;
  updatedAt: number;
  applied?: AttemptApplyRecord;
  /** Present for sets started with /boost. */
  boost?: BoostState;
  /** The last judge run and its synthesis (row 2703). */
  judge?: AttemptJudgeState;
}

export interface AttemptDiffFile {
  path: string;
  oldPath?: string;
  added: number;
  removed: number;
  binary?: boolean;
}

export interface AttemptDiff {
  baseCommit: string;
  files: AttemptDiffFile[];
  added: number;
  removed: number;
  /** SHA-256 of the patch; apply refuses when it changed since the preview. */
  patchHash: string;
}

export interface AttemptUsage {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  unpricedTokens: number;
}

export interface AttemptCompareEntry {
  attemptId: string;
  diff?: AttemptDiff;
  diffError?: string;
  /** The attempt's final assistant answer, bounded for display (row 2702). */
  answer?: string;
  answerTruncated?: boolean;
  answerError?: string;
  /** Unified patch of the attempt against its base commit, bounded for display (row 2702). */
  patch?: string;
  patchTruncated?: boolean;
  walkthrough?: TaskWalkthrough;
  walkthroughError?: string;
  usage?: AttemptUsage;
  usageError?: string;
}

export interface AttemptCompareResult {
  set: AttemptSetSnapshot;
  entries: AttemptCompareEntry[];
  /** Sets with checks: the attempts ordered by their check results (row 1710). */
  ranking?: AttemptCheckRank[];
}

export interface AttemptTarget {
  setId: string;
  attemptId: string;
}

export interface AttemptApplyPreview extends AttemptTarget {
  files: AttemptDiffFile[];
  patchHash: string;
  /** The project's HEAD is no longer the attempt's base commit. */
  headMoved: boolean;
  /** Files the patch touches that have local changes in the project's checkout. */
  blockedPaths: string[];
  /** Files a three-way apply onto the checkout's HEAD reports as conflicted. */
  expectedConflicts: string[];
  operationInProgress: "merge" | "cherry-pick" | "rebase" | null;
  canApply: boolean;
  reason?: string;
}

export interface AttemptApplyRequest extends AttemptTarget {
  expectedPatchHash: string;
}

export interface AttemptApplyResult {
  status: "applied" | "conflict" | "stale" | "refused";
  message: string;
  conflictedPaths: string[];
  detail?: string;
  set?: AttemptSetSnapshot;
}

export interface AttemptCleanupRequest {
  setId: string;
  attemptIds: string[];
  /** Sent only after the user confirmed that the worktrees and their uncommitted changes are deleted. */
  confirm: true;
}

export interface AttemptCleanupEntryResult {
  attemptId: string;
  archived: boolean;
  worktreeRemoved: boolean;
  message?: string;
  branchMessage?: string;
}

export interface AttemptCleanupResult {
  results: AttemptCleanupEntryResult[];
  set: AttemptSetSnapshot;
}

export type AttemptValidation<T> = { ok: true; value: T } | { ok: false; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PROFILE_ID = /^(?:default|reviewer|planner|custom:[A-Za-z0-9 _.-]{1,64})$/u;

function validateModelSelection(value: unknown): ModelSelection | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.providerId !== "string" || typeof value.modelId !== "string") return null;
  if (!value.providerId.trim() || !value.modelId.trim()) return null;
  return value as unknown as ModelSelection;
}

/** Runtime validation of a create request from the renderer (specs/attempts.md, "Lifecycle"). */
export function validateCreateAttemptSetRequest(input: unknown): AttemptValidation<ValidatedCreateAttemptSetRequest> {
  if (!isRecord(input)) return { ok: false, message: "The request is not valid." };
  const { workspacePath, workspaceIdentity, prompt, title, attempts, mode, boost } = input;
  if (typeof workspacePath !== "string" || !workspacePath.trim()) return { ok: false, message: "A project folder is required." };
  if (workspaceIdentity !== undefined && typeof workspaceIdentity !== "string") {
    return { ok: false, message: "The project identity is not valid." };
  }
  if (typeof prompt !== "string" || !prompt.trim()) return { ok: false, message: "Enter a prompt for the attempts." };
  if (prompt.length > ATTEMPT_MAX_PROMPT_CHARS) {
    return { ok: false, message: `The prompt is longer than ${ATTEMPT_MAX_PROMPT_CHARS.toLocaleString("en-US")} characters.` };
  }
  if (title !== undefined && typeof title !== "string") return { ok: false, message: "The title is not valid." };
  if (mode !== undefined && mode !== "build" && mode !== "edit") {
    return { ok: false, message: "Attempts start in Ask before changes or Edit automatically." };
  }
  if (!Array.isArray(attempts) || attempts.length < ATTEMPT_MIN_COUNT || attempts.length > ATTEMPT_MAX_COUNT) {
    return { ok: false, message: `Choose between ${ATTEMPT_MIN_COUNT} and ${ATTEMPT_MAX_COUNT} attempts.` };
  }
  const specs: AttemptSpec[] = [];
  for (const [index, attempt] of attempts.entries()) {
    if (!isRecord(attempt)) return { ok: false, message: `Attempt ${index + 1} is not valid.` };
    const modelSelection = validateModelSelection(attempt.modelSelection);
    if (modelSelection === null) return { ok: false, message: `Attempt ${index + 1} names an invalid model.` };
    const profile = attempt.agentProfile;
    if (profile !== undefined && (typeof profile !== "string" || !PROFILE_ID.test(profile))) {
      return { ok: false, message: `Attempt ${index + 1} names an invalid agent profile.` };
    }
    specs.push({
      ...(modelSelection ? { modelSelection } : {}),
      ...(typeof profile === "string" && profile !== "default" ? { agentProfile: profile } : {}),
    });
  }
  let boostState: BoostState | undefined;
  if (boost !== undefined) {
    const validated = validateBoostRequest(boost, prompt);
    if (!validated.ok) return validated;
    boostState = validated.value;
  }
  const trimmedTitle = typeof title === "string" ? title.trim().slice(0, ATTEMPT_MAX_TITLE_CHARS) : "";
  return {
    ok: true,
    value: {
      workspacePath,
      ...(typeof workspaceIdentity === "string" && workspaceIdentity.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
      prompt,
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      attempts: specs,
      ...(mode ? { mode } : {}),
      ...(boostState ? { boost: boostState } : {}),
    },
  };
}

/** A short title from the prompt's first line when none was given. */
export function defaultAttemptSetTitle(prompt: string): string {
  const firstLine = prompt.split("\n").map((line) => line.trim()).find(Boolean) ?? "Attempts";
  return firstLine.length > ATTEMPT_MAX_TITLE_CHARS ? `${firstLine.slice(0, ATTEMPT_MAX_TITLE_CHARS - 1)}…` : firstLine;
}

/** The set's status from its attempts; `closed` is explicit and kept. */
export function deriveAttemptSetStatus(
  set: Pick<AttemptSetSnapshot, "attempts" | "status" | "applied"> & Partial<Pick<AttemptSetSnapshot, "boost">>,
): AttemptSetStatus {
  if (set.status === "closed") return "closed";
  if (set.attempts.some((attempt) => ATTEMPT_ACTIVE_STATUSES.includes(attempt.status))) return "running";
  // A boost set keeps running while a check or its review runs (specs/multi-agent-commands.md).
  if (!set.applied && set.boost) {
    if (set.attempts.some((attempt) => attempt.checkStatus !== undefined && ATTEMPT_BOOST_ACTIVE_CHECK_STATUSES.includes(attempt.checkStatus))) return "running";
    if (set.boost.review?.status === "running") return "running";
  }
  return set.applied ? "applied" : "ready";
}

// ---- Memory gate (the runtime's local-subagent rule, specs/local-model-agent-aids.md) ----

const GIB = 1024 * 1024 * 1024;
export const ATTEMPT_DEFAULT_MODEL_MEMORY_BYTES = 8 * GIB;
export const ATTEMPT_SAME_MODEL_EXTRA_BYTES = 1 * GIB;
export const ATTEMPT_RECENT_ADMISSION_MS = 60_000;
export const ATTEMPT_MEMORY_RECHECK_MS = 2_000;

export interface AttemptMemoryRequest {
  modelKey: string;
  memoryBytes?: number;
}

export interface AttemptMemoryState {
  freeBytes: number;
  totalBytes: number;
  now: number;
  /** Local attempts of this Host that are running. */
  running: ReadonlyArray<{ modelKey: string; estimateBytes: number; startedAt: number }>;
}

export interface AttemptMemoryDecision {
  admit: boolean;
  estimateBytes: number;
  reserveBytes: number;
  availableBytes: number;
}

export function decideAttemptMemoryAdmission(request: AttemptMemoryRequest, state: AttemptMemoryState): AttemptMemoryDecision {
  const sameModel = state.running.some((entry) => entry.modelKey === request.modelKey);
  const estimateBytes = sameModel
    ? ATTEMPT_SAME_MODEL_EXTRA_BYTES
    : request.memoryBytes && request.memoryBytes > 0
      ? request.memoryBytes
      : ATTEMPT_DEFAULT_MODEL_MEMORY_BYTES;
  const reserveBytes = Math.max(2 * GIB, Math.floor(state.totalBytes * 0.1));
  const recent = state.running
    .filter((entry) => state.now - entry.startedAt < ATTEMPT_RECENT_ADMISSION_MS)
    .reduce((sum, entry) => sum + entry.estimateBytes, 0);
  const availableBytes = state.freeBytes - recent;
  const admit = state.running.length === 0 || availableBytes >= estimateBytes + reserveBytes;
  return { admit, estimateBytes, reserveBytes, availableBytes };
}
