// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Multi-session subagent circuit-breaker & agent-harness guard service
 * (specs/council-r2-wave-b3-service-wiring.md, ledger rows #3410, #3422, #3424).
 *
 * Manages per-subagent circuit breakers with sticky one-shot teardown callbacks and per-episode
 * Token-0 tool schema locks (FM #78), phase caps, reasoning replay rules (FM #76), edit-epoch
 * tool deduplication including `run_pytest` (FM #77), atomic `edit_files_batch` staging/rollback,
 * and `180 s` `Verify-Loop (K <= 3)` verification (FM #71).
 */
import type { z } from "zod";
import { resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import {
  createSubagentCircuitBreaker,
  type SubagentCircuitDecision,
  type SubagentCircuitEvent,
  type SubagentCircuitLimits,
} from "@orvlet/shared/subagent-circuit-breaker";
import {
  compactMiddleObservations,
  createAgentEpisodeGuard,
  createVerifyLoop,
  editFilesBatch,
  harvestTrailingSearchReplace,
  parseToolArguments,
  projectVisibleVerifierInput,
  reasoningForReplay,
  repositoryTestVerdict,
  sanitizeThinkOnlyReply,
  type BatchEdit,
  type SyntaxValidator,
  type VerifierRawMessage,
  type VerifierRawToolObservation,
  type VisibleVerifierProjection,
} from "@orvlet/shared/agent-harness-guards";
import { createServiceDescriptor } from "#src/descriptors.js";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";
import type { WorkspaceScope } from "./sessionImportGuardService.js";

export interface EpisodePhasePolicy {
  readonly name: string;
  readonly maxDispatches: number;
  readonly toolCaps: Readonly<Record<string, number>>;
}

export type EpisodeGuardInstance = ReturnType<typeof createAgentEpisodeGuard>;
export type EpisodeDispatchResult<T> =
  | { status: "admitted"; ticket: symbol; value: T; remaining: number; notice: string }
  | { status: "refused" | "aborted"; notice: string; stallStreak: number };
export type EpisodeVerifyLoopInstance = ReturnType<typeof createVerifyLoop>;
export type VerifyLoopDecision = ReturnType<EpisodeVerifyLoopInstance["begin"]>;

export interface SubagentTripNotification {
  readonly subagentRunId: string;
  readonly workspaceKey: string;
  readonly decision: Extract<SubagentCircuitDecision, { status: "tripped" }>;
  readonly traceId?: TraceId;
}

export type SubagentTeardownCallback = (
  notification: SubagentTripNotification,
) => Promise<void> | void;

export interface StartSubagentBreakerParams extends WorkspaceScope {
  readonly subagentRunId: string;
  readonly limits: SubagentCircuitLimits;
  readonly startMs?: number;
  readonly onTrip?: SubagentTeardownCallback;
  readonly traceId?: TraceId;
}

export interface SubagentBreakerSnapshot {
  readonly subagentRunId: string;
  readonly workspaceKey: string;
  readonly tripped: boolean;
  readonly teardownInvoked: boolean;
  readonly lastDecision?: SubagentCircuitDecision;
}

export interface StartEpisodeGuardParams extends WorkspaceScope {
  readonly episodeId: string;
  readonly turnZeroToolsJson: string;
  readonly phases: readonly EpisodePhasePolicy[];
  readonly editTools: readonly string[];
  readonly refusalAccounting?: "model-turn";
  readonly traceId?: TraceId;
}

export interface AtomicBatchEditParams {
  readonly episodeId?: string;
  readonly files: ReadonlyMap<string, string>;
  readonly edits?: unknown;
  readonly rawTrailingEdits?: string;
  readonly validateAst?: SyntaxValidator;
  /** Optional transactional commit port; failures trigger fail-closed rollback reporting. */
  readonly commitFiles?: (
    nextFiles: ReadonlyMap<string, string>,
    changedPaths: readonly string[],
  ) => Promise<void>;
}

export type AtomicBatchEditResult =
  | { readonly ok: true; readonly files: ReadonlyMap<string, string>; readonly changedPaths: readonly string[] }
  | {
      readonly ok: false;
      readonly reason: "invalid-edit" | "ambiguous-search" | "invalid-syntax" | "no-change" | "harvest-failed" | "commit-failed";
      readonly rolledBack: true;
      readonly editIndex?: number;
      readonly message?: string;
    };

export interface BeginVerifyLoopParams {
  readonly episodeId: string;
  readonly baseSha: string;
  readonly startMs: number;
  readonly nowMs: number;
  readonly patchSha: string;
  readonly checkSha256: string;
  readonly maxAttempts?: number;
}

export interface ISubagentGuardService {
  startSubagentBreaker(params: StartSubagentBreakerParams): Promise<SubagentBreakerSnapshot>;
  observeSubagentEvent(subagentRunId: string, event: SubagentCircuitEvent): Promise<SubagentCircuitDecision>;
  getSubagentBreakerStatus(subagentRunId: string): Promise<SubagentBreakerSnapshot | null>;
  disposeSubagentBreaker(subagentRunId: string): Promise<boolean>;

  startEpisode(params: StartEpisodeGuardParams): Promise<{ episodeId: string; toolsSha256: string; workspaceKey: string }>;
  resolveToolsForTurn(episodeId: string, proposedToolsJson: string, modelTurn?: number): Promise<string>;
  advanceEpisodePhase(episodeId: string, phaseName: string): Promise<boolean>;
  dispatchEpisodeTool<T>(
    episodeId: string,
    tool: string,
    rawArguments: string,
    schema: z.ZodType<T>,
    modelTurn?: number,
  ): Promise<EpisodeDispatchResult<T>>;
  completeEpisodeTool(episodeId: string, ticket: symbol, outcome: "success" | "failed" | "edited"): Promise<boolean>;
  getEpisodeState(episodeId: string): Promise<ReturnType<EpisodeGuardInstance["state"]> | null>;
  resolveEpisodeTemperature(episodeId: string, currentTemperature: number): Promise<number>;
  disposeEpisode(episodeId: string): Promise<boolean>;

  stageAndApplyBatchEdit(params: AtomicBatchEditParams): Promise<AtomicBatchEditResult>;
  prepareReplayMessages<T extends { content: string; reasoning_content?: string }>(
    messages: readonly T[],
    sameUserTurn: boolean,
  ): Promise<Array<{ content: string; reasoning_content?: string }>>;
  projectVisibleVerifierInput(input: {
    readonly messages?: readonly VerifierRawMessage[];
    readonly toolObservations?: readonly VerifierRawToolObservation[];
  }): VisibleVerifierProjection;
  compactObservations<T extends { role: string; content: string }>(messages: readonly T[]): Promise<T[]>;
  beginVerifyLoop(params: BeginVerifyLoopParams): Promise<VerifyLoopDecision>;
  reportVerifyOutcome(episodeId: string, nowMs: number, ticket: symbol, input: unknown): Promise<VerifyLoopDecision>;
  tickVerifyLoop(episodeId: string, nowMs: number): Promise<VerifyLoopDecision | undefined>;
}

export const ISubagentGuardService = createServiceDescriptor<ISubagentGuardService>(
  "council:subagent-guard",
);

export interface SubagentGuardServiceOptions {
  readonly nowMs?: () => number;
  readonly onCircuitTrip?: SubagentTeardownCallback;
  readonly logger?: ServiceLogger;
}

interface ActiveBreakerEntry {
  readonly subagentRunId: string;
  readonly workspaceKey: string;
  readonly traceId?: TraceId;
  readonly breaker: ReturnType<typeof createSubagentCircuitBreaker>;
  readonly onTrip?: SubagentTeardownCallback;
  teardownInvoked: boolean;
  lastDecision?: SubagentCircuitDecision;
}

interface ActiveEpisodeEntry {
  readonly episodeId: string;
  readonly workspaceKey: string;
  readonly traceId?: TraceId;
  readonly guard: EpisodeGuardInstance;
  verifyLoop?: EpisodeVerifyLoopInstance;
}

export class SubagentGuardService implements ISubagentGuardService {
  private readonly breakers = new Map<string, ActiveBreakerEntry>();
  private readonly episodes = new Map<string, ActiveEpisodeEntry>();
  private readonly nowMs: () => number;
  private readonly onCircuitTrip: SubagentTeardownCallback | undefined;
  private readonly logger: ServiceLogger;

  constructor(options: SubagentGuardServiceOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onCircuitTrip = options.onCircuitTrip;
    this.logger = options.logger ?? createServiceLogger("SubagentGuardService");
  }

  async startSubagentBreaker(params: StartSubagentBreakerParams): Promise<SubagentBreakerSnapshot> {
    const runId = params.subagentRunId.trim();
    if (!runId) throw new Error("subagentRunId must be non-empty.");
    if (this.breakers.has(runId)) throw new Error(`Subagent breaker '${runId}' is already registered.`);
    const entry: ActiveBreakerEntry = {
      subagentRunId: runId,
      workspaceKey: resolveWorkspaceKey(params),
      traceId: params.traceId,
      breaker: createSubagentCircuitBreaker(params.limits, params.startMs ?? this.nowMs()),
      onTrip: params.onTrip,
      teardownInvoked: false,
    };
    this.breakers.set(runId, entry);
    return this.snapshotBreaker(entry);
  }

  async observeSubagentEvent(subagentRunId: string, event: SubagentCircuitEvent): Promise<SubagentCircuitDecision> {
    const entry = this.breakers.get(subagentRunId);
    if (!entry) throw new Error(`Unknown subagentRunId '${subagentRunId}'.`);
    const decision = entry.breaker.observe(event);
    entry.lastDecision = decision;
    if (decision.status === "tripped" && !entry.teardownInvoked) {
      entry.teardownInvoked = true;
      this.logger.warn(entry.traceId, `Subagent circuit tripped for '${entry.subagentRunId}' in '${entry.workspaceKey}' (reason=${decision.reason})`);
      const notification: SubagentTripNotification = {
        subagentRunId: entry.subagentRunId,
        workspaceKey: entry.workspaceKey,
        decision,
        traceId: entry.traceId,
      };
      for (const callback of [entry.onTrip, this.onCircuitTrip]) {
        if (!callback) continue;
        try {
          await callback(notification);
        } catch (error) {
          this.logger.error(entry.traceId, `Subagent teardown callback failed for '${entry.subagentRunId}': ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return decision;
  }

  async getSubagentBreakerStatus(subagentRunId: string): Promise<SubagentBreakerSnapshot | null> {
    const entry = this.breakers.get(subagentRunId);
    return entry ? this.snapshotBreaker(entry) : null;
  }

  async disposeSubagentBreaker(subagentRunId: string): Promise<boolean> {
    return this.breakers.delete(subagentRunId);
  }

  async startEpisode(params: StartEpisodeGuardParams): Promise<{ episodeId: string; toolsSha256: string; workspaceKey: string }> {
    const episodeId = params.episodeId.trim();
    if (!episodeId) throw new Error("episodeId must be non-empty.");
    if (this.episodes.has(episodeId)) throw new Error(`Episode '${episodeId}' is already registered.`);
    const workspaceKey = resolveWorkspaceKey(params);
    const guard = createAgentEpisodeGuard(params.turnZeroToolsJson, params.phases, params.editTools, params.refusalAccounting);
    this.episodes.set(episodeId, { episodeId, workspaceKey, traceId: params.traceId, guard });
    return { episodeId, toolsSha256: guard.toolsSha256, workspaceKey };
  }

  async resolveToolsForTurn(episodeId: string, proposedToolsJson: string, modelTurn?: number): Promise<string> {
    return this.requireEpisode(episodeId).guard.toolsForTurn(proposedToolsJson, modelTurn);
  }

  async advanceEpisodePhase(episodeId: string, phaseName: string): Promise<boolean> {
    return this.requireEpisode(episodeId).guard.advancePhase(phaseName);
  }

  async dispatchEpisodeTool<T>(episodeId: string, tool: string, rawArguments: string, schema: z.ZodType<T>, modelTurn?: number): Promise<EpisodeDispatchResult<T>> {
    return this.requireEpisode(episodeId).guard.dispatch(tool, rawArguments, schema, modelTurn);
  }

  async completeEpisodeTool(episodeId: string, ticket: symbol, outcome: "success" | "failed" | "edited"): Promise<boolean> {
    return this.requireEpisode(episodeId).guard.complete(ticket, outcome);
  }

  async getEpisodeState(episodeId: string): Promise<ReturnType<EpisodeGuardInstance["state"]> | null> {
    return this.episodes.get(episodeId)?.guard.state() ?? null;
  }

  async resolveEpisodeTemperature(episodeId: string, currentTemperature: number): Promise<number> {
    return this.requireEpisode(episodeId).guard.temperature(currentTemperature);
  }

  async disposeEpisode(episodeId: string): Promise<boolean> {
    return this.episodes.delete(episodeId);
  }

  parseArguments<T>(raw: string, schema: z.ZodType<T>) { return parseToolArguments(raw, schema); }
  sanitizeAssistantText(text: string): string { return sanitizeThinkOnlyReply(text); }
  evaluateRepoTestVerdict(ran: number, failed: number, exitCode: number) { return repositoryTestVerdict(ran, failed, exitCode); }

  async prepareReplayMessages<T extends { content: string; reasoning_content?: string }>(
    messages: readonly T[],
    sameUserTurn: boolean,
  ): Promise<Array<{ content: string; reasoning_content?: string }>> {
    return messages.map((message) => reasoningForReplay(message, sameUserTurn));
  }

  projectVisibleVerifierInput(input: {
    readonly messages?: readonly VerifierRawMessage[];
    readonly toolObservations?: readonly VerifierRawToolObservation[];
  }): VisibleVerifierProjection {
    return projectVisibleVerifierInput(input);
  }

  async compactObservations<T extends { role: string; content: string }>(messages: readonly T[]): Promise<T[]> {
    return compactMiddleObservations(messages);
  }

  async stageAndApplyBatchEdit(params: AtomicBatchEditParams): Promise<AtomicBatchEditResult> {
    let editsToApply: unknown = params.edits;
    if (editsToApply === undefined && params.rawTrailingEdits !== undefined) {
      const harvested = harvestTrailingSearchReplace(params.rawTrailingEdits);
      if (!harvested.ok) return { ok: false, reason: "harvest-failed", rolledBack: true, message: harvested.message };
      editsToApply = harvested.edits satisfies BatchEdit[];
    }
    const staged = editFilesBatch(params.files, editsToApply, params.validateAst);
    if (!staged.ok) {
      return {
        ok: false,
        reason: staged.reason,
        rolledBack: true,
        ...(staged.editIndex !== undefined ? { editIndex: staged.editIndex } : {}),
      };
    }
    if (params.commitFiles) {
      try {
        await params.commitFiles(staged.files, staged.changedPaths);
      } catch (error) {
        const traceId = params.episodeId ? this.episodes.get(params.episodeId)?.traceId : undefined;
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(traceId, `Atomic batch edit commit failed and rolled back (${staged.changedPaths.length} file(s)): ${message}`);
        return { ok: false, reason: "commit-failed", rolledBack: true, message };
      }
    }
    return { ok: true, files: staged.files, changedPaths: staged.changedPaths };
  }

  async beginVerifyLoop(params: BeginVerifyLoopParams): Promise<VerifyLoopDecision> {
    const entry = this.requireEpisode(params.episodeId);
    entry.verifyLoop ??= createVerifyLoop(params.baseSha, params.startMs, params.maxAttempts);
    return entry.verifyLoop.begin(params.nowMs, params.patchSha, params.checkSha256);
  }

  async reportVerifyOutcome(episodeId: string, nowMs: number, ticket: symbol, input: unknown): Promise<VerifyLoopDecision> {
    const entry = this.requireEpisode(episodeId);
    if (!entry.verifyLoop) throw new Error(`Verify-Loop not started for episode '${episodeId}'.`);
    return entry.verifyLoop.report(nowMs, ticket, input);
  }

  async tickVerifyLoop(episodeId: string, nowMs: number): Promise<VerifyLoopDecision | undefined> {
    const entry = this.requireEpisode(episodeId);
    if (!entry.verifyLoop) throw new Error(`Verify-Loop not started for episode '${episodeId}'.`);
    return entry.verifyLoop.tick(nowMs);
  }

  private requireEpisode(episodeId: string): ActiveEpisodeEntry {
    const entry = this.episodes.get(episodeId);
    if (!entry) throw new Error(`Unknown episodeId '${episodeId}'.`);
    return entry;
  }

  private snapshotBreaker(entry: ActiveBreakerEntry): SubagentBreakerSnapshot {
    return {
      subagentRunId: entry.subagentRunId,
      workspaceKey: entry.workspaceKey,
      tripped: entry.lastDecision?.status === "tripped",
      teardownInvoked: entry.teardownInvoked,
      ...(entry.lastDecision ? { lastDecision: entry.lastDecision } : {}),
    };
  }
}

export function createSubagentGuardService(
  options: SubagentGuardServiceOptions = {},
): SubagentGuardService {
  return new SubagentGuardService(options);
}
