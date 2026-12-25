// Best-of-N attempt sets (specs/attempts.md). Local Host only.
import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type AttemptApplyPreview,
  type AttemptApplyRequest,
  type AttemptApplyResult,
  type AttemptCleanupRequest,
  type AttemptCleanupResult,
  type AttemptCompareResult,
  type AttemptJudgeRequest,
  type AttemptSetSnapshot,
  type AttemptSynthesisRequest,
  type AttemptTarget,
  type AttemptWorkspaceRef,
  type BoostCheckDetection,
  type CreateAttemptSetRequest,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface IAttemptService {
  /** Validates, persists the set and returns at once; worktrees and tasks are created in the background. */
  createAttemptSet(request: CreateAttemptSetRequest): Promise<AttemptSetSnapshot>;
  /** Sets of one project (or all), newest first; closed sets only when asked. */
  listAttemptSets(params?: Partial<AttemptWorkspaceRef> & { includeClosed?: boolean }): Promise<AttemptSetSnapshot[]>;
  getAttemptSet(params: { setId: string }): Promise<AttemptSetSnapshot | null>;
  /** Status, diff, walkthrough and cost of every attempt; a part that fails carries its error. */
  compareAttemptSet(params: { setId: string }): Promise<AttemptCompareResult>;
  stopAttempt(target: AttemptTarget): Promise<AttemptSetSnapshot>;
  /** Read-only: files, blocked paths, moved HEAD and expected conflicts. */
  previewApply(target: AttemptTarget): Promise<AttemptApplyPreview>;
  applyAttempt(request: AttemptApplyRequest): Promise<AttemptApplyResult>;
  /** Archives the tasks and removes the worktrees of the named attempts; requires `confirm: true`. */
  cleanupAttempts(request: AttemptCleanupRequest): Promise<AttemptCleanupResult>;
  /** /boost: the project's checks, the sandbox they run in and whether the folder is trusted. Runs nothing. */
  detectBoostChecks(params: AttemptWorkspaceRef): Promise<BoostCheckDetection>;
  /** Stops every active attempt of the set, its running check and its review. Removes nothing. */
  stopAttemptSet(params: { setId: string }): Promise<AttemptSetSnapshot>;
  /** /boost: runs the comparing review again when nothing of the set is active. */
  reviewAttemptSet(params: { setId: string }): Promise<AttemptSetSnapshot>;
  /** Row 2703: a chosen model scores every attempt against a rubric; the set keeps the scorecards. */
  judgeAttemptSet(request: AttemptJudgeRequest): Promise<AttemptSetSnapshot>;
  /** Row 2703: the judge merges several attempts into one proposed diff; nothing is applied. */
  synthesizeAttemptSet(request: AttemptSynthesisRequest): Promise<AttemptSetSnapshot>;
  /** Row 2703: applies the reviewed proposal to the project after its hash is confirmed. */
  applyJudgeSynthesis(request: { setId: string; expectedPatchHash: string }): Promise<AttemptApplyResult>;
  /** Row 2703: drops the proposal without applying it. */
  dismissJudgeSynthesis(params: { setId: string }): Promise<AttemptSetSnapshot>;
  readonly onDidChangeSet: Event<AttemptSetSnapshot>;
}

export const IAttemptService = createServiceDescriptor<IAttemptService>(ServiceChannels.Attempts);
