/* oxlint-disable eslint(max-lines) -- The single writer of the comparison files: turns, votes and councils (specs/model-comparisons.md, specs/model-council.md) share one serialized write path and one admission state, kept in this one service factory. */
// Local Host implementation of IModelComparisonService (specs/model-comparisons.md). The service
// is the only writer of the comparison files; models are called through the workspace agent.
import { randomInt, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Emitter } from "@orvlet/rpc";
import { acquireFileLock, withFileLock } from "@orvlet/shared/node";
import { HYBRID_MODEL_ID } from "@orvlet/shared/hybrid-routing";
import { isOrvletFileLockTimeoutError, isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  MODEL_COMPARISON_MAX_OUTPUT_TOKENS,
  MODEL_COMPARISON_NOTE_MAX,
  MODEL_COMPARISON_QUERY_SOURCE,
  MODEL_COMPARISON_REQUEST_TIMEOUT_MS,
  MODEL_COMPARISON_TITLE_MAX,
  MODEL_COUNCIL_QUERY_SOURCE,
  approveCrossLabBallotParamsSchema,
  arenaLeaderboard,
  arenaVotes,
  buildCouncilDelegatePrompt,
  buildCouncilPrompt,
  comparisonBatches,
  comparisonMessagesFor,
  comparisonModelIdSchema,
  comparisonPresetsFileSchema,
  comparisonTitleFromPrompt,
  createComparisonParamsSchema,
  decisionLedgerWorkspaceParamsSchema,
  deriveDecisionStatus,
  evaluateCouncilBar,
  exportDecisionClaimCapsuleParamsSchema,
  getDecisionParamsSchema,
  modelComparisonSchema,
  parseCouncilReply,
  ratifyCrossLabDecisionParamsSchema,
  renameComparisonParamsSchema,
  retryCrossLabSeatParamsSchema,
  runCouncilParamsSchema,
  saveComparisonPresetParamsSchema,
  sendComparisonPromptParamsSchema,
  shouldSuggestRtvBracket,
  supersedeDecisionParamsSchema,
  toModelComparisonSummary,
  toModelComparisonView,
  voteComparisonParamsSchema,
  type ComparisonAnswer,
  type ComparisonCouncilVerdict,
  type ComparisonPreset,
  type ComparisonTurn,
  type CouncilBracketRound,
  type CouncilChairStrategy,
  type CouncilSeatConfig,
  type CouncilSessionConfig,
  type CouncilWorkspaceRef,
  type ModelComparison,
  type ModelComparisonMode,
  type ModelComparisonView,
} from "@orvlet/shared/model-comparisons";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { getAppConfigDir } from "#src/paths.js";
import type { IModelComparisonService, ModelComparisonChange } from "./modelComparison.js";
import {
  ComparisonError,
  describe,
  parseComparisonModel,
  parseParams,
  doneAnswer,
  reportedUsage,
  type ModelComparisonTextGenerator,
} from "./modelComparisonRequests.js";
import { extractCouncilTrajectorySummaries } from "./councilTrajectory.js";
import { computeCouncilTelemetry } from "./councilKish.js";
import { scoreMinoritySentinel } from "./councilMinoritySentinel.js";
import {
  buildRtvFinalChairPrompt,
  runRtvBracketTournament,
  type AnonymizedBracketEntrant,
} from "./councilRtv.js";
import {
  createCrossLab5x5Orchestrator,
  createInitialCrossLabState,
  isLocalExternalAgentHeuristic,
} from "./crossLab5x5Orchestrator.js";
import { createDecisionLedgerStore } from "./decisionLedgerStore.js";
import type { ReadOnlyCouncilSeatRunner } from "./readOnlyCouncilSeatRunner.js";

const logger = createServiceLogger("model-comparisons");
const PRESETS_FILE = "presets.json";

export type { ModelComparisonTextGenerator };

export interface ModelComparisonServiceOptions extends ModelComparisonTextGenerator {
  /** Folder of the comparison files; `~/.orvlet/v2/model-comparisons` by default. */
  dir?: string;
  /** Folder of workspace Decision Ledgers; `~/.orvlet/v2/decision-ledgers` by default. */
  decisionLedgerDir?: string;
  /** Isolated read-only seat runner for 5x5 Cross-Lab Council (supports cloud models, local models, and enforced read-only external agents). */
  readOnlySeatRunner?: ReadOnlyCouncilSeatRunner;
  /** Whether the model is served from this Mac or the local network (runs one at a time). */
  isLocalModel?: (model: string) => boolean;
  /** Whether the model is still configured; an unconfigured model's answer is an error. */
  isConfiguredModel?: (model: string) => boolean;
  /** The level used when none was chosen: the first the model's configuration lists. */
  isConfiguredCouncilModel?: (model: string) => boolean;
  /** Whether an external agent id is installed & eligible for the given 5x5 execution mode. */
  isConfiguredExternalAgent?: (agentId: string, executionMode: "text-only" | "read-only-agent") => boolean;
  defaultReasoningLevel?: (model: string) => string | undefined;
  now?: () => number;
  /** 0 or 1: which model is Response A in a blind turn. */
  pickFirst?: () => number;
  /** 0 or 1: which model of a blind turn runs first when they run one after another. */
  pickRunFirst?: () => number;
  /** The order delegates are labelled in for a council; drawn at random by default. */
  shuffleDelegates?: (modelIndexes: number[]) => number[];
}

export { parseComparisonModel };

function isCouncilProviderModel(
  model: string,
  configured?: (model: string) => boolean,
  options?: { allowExternalAgent?: boolean; externalConfigured?: (agentId: string) => boolean },
): boolean {
  const { providerId, modelId } = parseComparisonModel(model);
  if (providerId === "external-agent") {
    return Boolean(options?.allowExternalAgent) && (options?.externalConfigured?.(modelId) ?? true);
  }
  return modelId !== HYBRID_MODEL_ID && (configured?.(model) ?? true);
}

export function createModelComparisonService(options: ModelComparisonServiceOptions): IModelComparisonService & {
  disposeAll(): void;
  /** Resolves when the comparison's running turn finished (tests). */
  whenIdle(comparisonId: string): Promise<void>;
} {
  const dir = options.dir ?? join(getAppConfigDir(), "model-comparisons");
  const now = options.now ?? Date.now;
  const pickFirst = options.pickFirst ?? (() => randomInt(2));
  const pickRunFirst = options.pickRunFirst ?? (() => randomInt(2));
  const shuffleDelegates =
    options.shuffleDelegates ??
    ((modelIndexes: number[]) => {
      const shuffled = [...modelIndexes];
      for (let index = shuffled.length - 1; index > 0; index -= 1) {
        const swap = randomInt(index + 1);
        [shuffled[index], shuffled[swap]] = [shuffled[swap]!, shuffled[index]!];
      }
      return shuffled;
    });
  const changes = new Emitter<ModelComparisonChange>();
  const decisionLedger = createDecisionLedgerStore({
    ...(options.decisionLedgerDir ? { dir: options.decisionLedgerDir } : {}),
    now,
  });
  /** The last copy this Host read or wrote, by id (for change events). */
  const known = new Map<string, ModelComparison>();
  const running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  /** Manual chair runs. Workbench runs also support the turn Stop action. */
  const councils = new Map<string, { controller: AbortController; done: Promise<void>; stopWithTurn: boolean; turnId: string }>();
  const queues = new Map<string, Promise<unknown>>();
  const ratifying = new Map<string, Promise<import("@orvlet/shared/model-comparisons").DecisionLedgerEntry>>();

  const fileOf = (id: string) => join(dir, `${id}.json`);

  /** Runs writes of one comparison one after another. */
  function serialized<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    queues.set(id, next);
    const clear = () => { if (queues.get(id) === next) queues.delete(id); };
    void next.then(clear, clear);
    return next;
  }

  async function readFromDisk(id: string): Promise<ModelComparison | null> {
    let raw: string;
    try {
      raw = await readFile(fileOf(id), "utf8");
    } catch {
      return null;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      logger.warn(undefined, "a comparison file is not valid JSON and is skipped", { id });
      return null;
    }
    const parsed = modelComparisonSchema.safeParse(value);
    if (!parsed.success) {
      logger.warn(undefined, "a comparison file is invalid and is skipped", { id });
      return null;
    }
    return parsed.data;
  }

  async function load(id: string): Promise<ModelComparison> {
    if (!/^[a-z0-9-]{8,64}$/u.test(id)) throw new ComparisonError("Unknown comparison.");
    const comparison = await readFromDisk(id);
    if (!comparison) throw new ComparisonError("Unknown comparison.");
    known.set(id, comparison);
    return comparison;
  }

  /**
   * Applies one change to the current file (re-read first, so another window's turns, votes and
   * renames are kept) and writes it atomically. `change` returns null when there is nothing to do.
   */
  async function update(
    id: string,
    change: (current: ModelComparison) => ModelComparison | null,
  ): Promise<ModelComparison> {
    if (!/^[a-z0-9-]{8,64}$/u.test(id)) throw new ComparisonError("Unknown comparison.");
    return serialized(id, () => withFileLock(fileOf(id), async () => {
      const current = await load(id);
      const next = change(current);
      return next ? persist(next, current.revision) : current;
    }));
  }

  async function persist(next: ModelComparison, baseRevision: number): Promise<ModelComparison> {
    // Never write what the next read would reject (and so drop): refuse it here instead.
    const checked = modelComparisonSchema.safeParse({ ...next, revision: baseRevision + 1, updatedAt: now() });
    if (!checked.success) throw new ComparisonError(checked.error.issues[0]?.message ?? "The comparison is not valid.");
    const written: ModelComparison = checked.data;
    await mkdir(dir, { recursive: true });
    const temporary = `${fileOf(next.id)}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(written, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, fileOf(next.id));
    known.set(next.id, written);
    changes.fire({ comparisonId: next.id, summary: toModelComparisonSummary(written) });
    return written;
  }

  function view(comparison: ModelComparison): ModelComparisonView {
    const projected = toModelComparisonView(comparison, running.has(comparison.id));
    if (comparison.councilConfig) {
      const latest = projected.turns.at(-1);
      projected.councilRunningTurnId = councils.get(comparison.id)?.turnId ??
        (projected.running && latest?.council?.status === "pending" ? latest.id : undefined);
    }
    return projected;
  }

  async function updateAnswer(id: string, turnId: string, modelIndex: number, patch: Partial<ComparisonAnswer>) {
    await update(id, (current) => {
      // The turn may have been deleted with its comparison in another window: nothing to save.
      if (!current.turns.some((turn) => turn.id === turnId)) return null;
      return {
        ...current,
        turns: current.turns.map((turn) =>
          turn.id !== turnId
            ? turn
            : {
                ...turn,
                answers: turn.answers.map((answer) => (answer.modelIndex === modelIndex ? { ...answer, ...patch } : answer)),
              },
        ),
      };
    });
  }

  async function runTurn(ref: { workspacePath: string; workspaceIdentity?: string }, before: ModelComparison, turnId: string, prompt: string, controller: AbortController) {
    // Blind: local models run one after another, so the run order is drawn again every turn
    // (independently of the A/B order); a fixed order would let "finished first" name a model.
    const indexes = before.mode === "blind" && pickRunFirst() === 1 ? [1, 0] : before.models.map((_, index) => index);
    const batches = before.councilConfig
      ? [indexes]
      : comparisonBatches(indexes, (index) => options.isLocalModel?.(before.models[index]!) ?? false);
    const answerOne = async (modelIndex: number) => {
      const model = before.models[modelIndex]!;
      if (controller.signal.aborted) {
        await updateAnswer(before.id, turnId, modelIndex, { status: "error", error: "Stopped" });
        return;
      }
      const configured = before.councilConfig ? options.isConfiguredCouncilModel ?? options.isConfiguredModel : options.isConfiguredModel;
      if (before.councilConfig ? !isCouncilProviderModel(model, configured) : configured?.(model) === false) {
        await updateAnswer(before.id, turnId, modelIndex, { status: "error", error: "Model not configured" });
        return;
      }
      const started = now();
      let answered: Partial<ComparisonAnswer>;
      try {
        const result = await options.generateText({
          workspacePath: ref.workspacePath,
          ...(before.origin ? { parentTaskId: before.origin.sessionId } : {}),
          ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
          selection: selectionFor(before, modelIndex),
          messages: before.councilConfig
            ? buildCouncilDelegatePrompt(prompt, before.councilConfig.seats[modelIndex]!, before.councilConfig.rubric)
            : comparisonMessagesFor(before, modelIndex, prompt),
          querySource: MODEL_COMPARISON_QUERY_SOURCE,
          maxOutputTokens: MODEL_COMPARISON_MAX_OUTPUT_TOKENS,
          requestTimeoutMs: MODEL_COMPARISON_REQUEST_TIMEOUT_MS,
          signal: controller.signal,
        });
        answered = controller.signal.aborted
          ? { status: "error", error: "Stopped" }
          : doneAnswer(result, Math.max(0, now() - started));
      } catch (error) {
        await updateAnswer(before.id, turnId, modelIndex, {
          status: "error",
          error: controller.signal.aborted ? "Stopped" : describe(error).slice(0, 2000),
          durationMs: Math.max(0, now() - started),
        });
        return;
      }
      try {
        await updateAnswer(before.id, turnId, modelIndex, answered);
      } catch (error) {
        // Never replace the answer with an internal validation message.
        logger.warn(undefined, "saving an answer failed", { error: describe(error) });
        await updateAnswer(before.id, turnId, modelIndex, { status: "error", error: "The answer could not be saved." });
      }
    };
    for (const batch of batches) {
      await Promise.all(batch.map((modelIndex) => answerOne(modelIndex).catch((error) => logger.warn(undefined, "saving an answer failed", { error: describe(error) }))));
    }
  }

  function selectionFor(comparison: ModelComparison, modelIndex: number) {
    const model = comparison.models[modelIndex]!;
    const level = comparison.reasoningLevels?.[modelIndex] ?? options.defaultReasoningLevel?.(model);
    return { ...parseComparisonModel(model), ...(level ? { options: { reasoningLevel: level } } : {}) };
  }

  /** The chair's selection; a chair that is also a delegate keeps its chosen reasoning level. */
  function chairSelectionFor(comparison: ModelComparison, chairModel: string) {
    const delegateIndex = comparison.models.indexOf(chairModel);
    if (delegateIndex >= 0) return selectionFor(comparison, delegateIndex);
    const level = options.defaultReasoningLevel?.(chairModel);
    return { ...parseComparisonModel(chairModel), ...(level ? { options: { reasoningLevel: level } } : {}) };
  }

  async function updateVerdict(id: string, turnId: string, verdict: ComparisonCouncilVerdict) {
    await update(id, (current) => {
      // The turn may have been deleted with its comparison in another window: nothing to save.
      if (!current.turns.some((turn) => turn.id === turnId)) return null;
      return {
        ...current,
        turns: current.turns.map((turn) => (turn.id !== turnId ? turn : { ...turn, council: verdict })),
      };
    });
  }

  async function runCouncilTurn(
    ref: { workspacePath: string; workspaceIdentity?: string },
    before: ModelComparison,
    turn: ComparisonTurn,
    chairModel: string,
    createdAt: number,
    signal: AbortSignal,
    config?: CouncilSessionConfig,
    overrideChairStrategy?: CouncilChairStrategy,
  ) {
    const chairStrategy: CouncilChairStrategy = overrideChairStrategy ?? config?.chairStrategy ?? "single-pass";
    const base = {
      chairModel,
      createdAt,
      ...(config && !turn.councilConfig ? { chairConfig: config } : {}),
    };
    if (signal.aborted) {
      await updateVerdict(before.id, turn.id, { ...base, status: "error", error: "Stopped" });
      return;
    }
    const configured = config ? options.isConfiguredCouncilModel ?? options.isConfiguredModel : options.isConfiguredModel;
    if (config ? !isCouncilProviderModel(chairModel, configured) : configured?.(chairModel) === false) {
      await updateVerdict(before.id, turn.id, { ...base, status: "error", error: "Model not configured" });
      return;
    }
    const labelOrder = shuffleDelegates(before.models.map((_, index) => index));
    const trajectorySummaries = extractCouncilTrajectorySummaries(turn.answers, before.models);
    const suggestedRtvBracket = shouldSuggestRtvBracket(turn.answers);
    const started = now();
    let verdict: ComparisonCouncilVerdict;
    try {
      const chairSelection = chairSelectionFor(before, chairModel);
      let bracketRounds: CouncilBracketRound[] | undefined;
      let bracketInputTokens = 0;
      let bracketOutputTokens = 0;
      let hasBracketInputTokens = false;
      let hasBracketOutputTokens = false;
      let finalPrompt: string;

      if (chairStrategy === "rtv-bracket" && trajectorySummaries.length >= 2) {
        const summaryBySeat = new Map(trajectorySummaries.map((summary) => [summary.seatId, summary]));
        const entrants: AnonymizedBracketEntrant[] = [];
        labelOrder.forEach((modelIndex, position) => {
          const seatId = `seat-${modelIndex}`;
          const summary = summaryBySeat.get(seatId);
          if (!summary) return;
          entrants.push({
            seatId,
            delegateNumber: position + 1,
            summary,
            nonVoting: config?.seats[modelIndex]?.nonVoting,
          });
        });
        const bracket = await runRtvBracketTournament({
          prompt: turn.prompt,
          entrants,
          rubric: config?.rubric,
          workspacePath: ref.workspacePath,
          ...(before.origin ? { parentTaskId: before.origin.sessionId } : {}),
          ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
          chairSelection,
          generateText: options.generateText,
          signal,
          now,
        });
        bracketRounds = bracket.rounds;
        bracketInputTokens = bracket.inputTokens;
        bracketOutputTokens = bracket.outputTokens;
        hasBracketInputTokens = bracket.hasInputTokens;
        hasBracketOutputTokens = bracket.hasOutputTokens;
        finalPrompt = buildRtvFinalChairPrompt({
          prompt: turn.prompt,
          answers: turn.answers,
          summaries: trajectorySummaries,
          labelOrder,
          bracketRounds,
          championDelegateNumber: bracket.champion.delegateNumber,
          config,
        });
      } else {
        finalPrompt = buildCouncilPrompt(turn.prompt, turn.answers, labelOrder, config);
      }

      const result = await options.generateText({
        workspacePath: ref.workspacePath,
        ...(before.origin ? { parentTaskId: before.origin.sessionId } : {}),
        ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
        selection: chairSelection,
        messages: [{ role: "user", content: finalPrompt }],
        querySource: MODEL_COUNCIL_QUERY_SOURCE,
        maxOutputTokens: MODEL_COMPARISON_MAX_OUTPUT_TOKENS,
        requestTimeoutMs: MODEL_COMPARISON_REQUEST_TIMEOUT_MS,
        signal,
      });
      const finalUsage = reportedUsage(result, Math.max(0, now() - started));
      const usage = {
        durationMs: finalUsage.durationMs,
        ...(finalUsage.inputTokens !== undefined || hasBracketInputTokens
          ? { inputTokens: (finalUsage.inputTokens ?? 0) + bracketInputTokens }
          : {}),
        ...(finalUsage.outputTokens !== undefined || hasBracketOutputTokens
          ? { outputTokens: (finalUsage.outputTokens ?? 0) + bracketOutputTokens }
          : {}),
      };
      const parsed = parseCouncilReply(typeof result.text === "string" ? result.text : "", labelOrder, config);
      const barPassed = parsed && config ? evaluateCouncilBar(parsed, config, turn.answers) : undefined;
      if (parsed) {
        const completedAnswers = turn.answers.filter((answer) => answer.status === "done");
        const summaryBySeat = new Map(trajectorySummaries.map((summary) => [summary.seatId, summary]));
        const seatInputs = completedAnswers
          .map((answer) => {
            const modelId = before.models[answer.modelIndex];
            if (!modelId) return undefined;
            const seatId = `seat-${answer.modelIndex}`;
            const overallScore = parsed.scores.find((entry) => entry.modelIndex === answer.modelIndex)?.score;
            const rubricScores = parsed.rubricScores
              ?.filter((entry) => entry.modelIndex === answer.modelIndex)
              .map(({ criterionId, score }) => ({ criterionId, score }));
            return {
              seatId,
              modelId,
              text: answer.text,
              nonVoting: config?.seats[answer.modelIndex]?.nonVoting,
              ...(overallScore !== undefined ? { overallScore } : {}),
              ...(rubricScores?.length ? { rubricScores } : {}),
              ...(summaryBySeat.get(seatId) ? { summary: summaryBySeat.get(seatId) } : {}),
            };
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
        const telemetry =
          seatInputs.length >= 1
            ? computeCouncilTelemetry({ seats: seatInputs, chairStrategy, suggestedRtvBracket })
            : undefined;
        const minoritySentinel =
          seatInputs.length >= 2 && telemetry?.pairwiseCorrelationMatrix
            ? scoreMinoritySentinel({
                seats: seatInputs,
                pairwiseCorrelationMatrix: telemetry.pairwiseCorrelationMatrix,
                disagreements: parsed.disagreements,
                dissenterHighlights: parsed.dissenterHighlights,
              })
            : undefined;
        verdict = {
          ...base,
          status: "done",
          ...usage,
          ...parsed,
          ...(barPassed !== undefined ? { barPassed } : {}),
          chairStrategy,
          ...(trajectorySummaries.length ? { trajectorySummaries } : {}),
          ...(bracketRounds?.length ? { bracketRounds } : {}),
          ...(telemetry ? { telemetry } : {}),
          ...(minoritySentinel ? { minoritySentinel } : {}),
        };
      } else {
        verdict = { ...base, status: "error", error: "The chair's reply could not be read.", ...usage };
      }
    } catch (error) {
      verdict = {
        ...base,
        status: "error",
        error: describe(error).slice(0, 2000),
        durationMs: Math.max(0, now() - started),
      };
    }
    if (signal.aborted) verdict = { ...base, status: "error", error: "Stopped" };
    try {
      await updateVerdict(before.id, turn.id, verdict);
    } catch (error) {
      // Never replace the verdict with an internal validation message.
      logger.warn(undefined, "saving a council verdict failed", { error: describe(error) });
      await updateVerdict(before.id, turn.id, { ...base, status: "error", error: "The verdict could not be saved." });
    }
  }

  function assertCouncilWorkspace(current: ModelComparison, ref: CouncilWorkspaceRef) {
    const key = (workspace: CouncilWorkspaceRef) => workspace.workspaceIdentity?.trim() || workspace.workspacePath;
    if ((current.councilWorkspace && (key(current.councilWorkspace) !== key(ref) ||
        current.councilWorkspace.workspacePath !== ref.workspacePath)) ||
        (current.origin && current.origin.workspaceKey !== key(ref))) {
      throw new ComparisonError("Open the Council's original local project to run it.");
    }
  }

  function validateCouncilModels(config: CouncilSessionConfig) {
    const configured = options.isConfiguredCouncilModel ?? options.isConfiguredModel;
    const isCrossLab = config.protocol === "cross-lab-5x5";
    const executionMode = config.executionMode ?? "read-only-agent";
    const seatOpts = isCrossLab
      ? {
          allowExternalAgent: true,
          externalConfigured: options.isConfiguredExternalAgent
            ? (agentId: string) => options.isConfiguredExternalAgent!(agentId, executionMode)
            : undefined,
        }
      : undefined;
    for (const seat of config.seats) {
      if (!isCouncilProviderModel(seat.model, configured, seatOpts)) {
        throw new ComparisonError("Choose enabled provider models or eligible agents for the Council.");
      }
      if (seat.fallbackModel && !isCouncilProviderModel(seat.fallbackModel, configured, seatOpts)) {
        throw new ComparisonError("Choose enabled provider models or eligible agents for seat fallbacks.");
      }
    }
    if (!isCouncilProviderModel(config.chairModel, configured)) {
      throw new ComparisonError("Choose an enabled provider model for the Council chair.");
    }
  }

  function isCrossLabSeatLocal(model: string, seat?: CouncilSeatConfig): boolean {
    if (seat?.localExecution) return true;
    return (options.isLocalModel?.(model) ?? false) || isLocalExternalAgentHeuristic(model);
  }

  function isCrossLabSeatAvailable(model: string, executionMode: "text-only" | "read-only-agent"): boolean {
    const configured = options.isConfiguredCouncilModel ?? options.isConfiguredModel;
    return isCouncilProviderModel(model, configured, {
      allowExternalAgent: true,
      externalConfigured: options.isConfiguredExternalAgent
        ? (agentId: string) => options.isConfiguredExternalAgent!(agentId, executionMode)
        : undefined,
    });
  }

  const crossLabOrchestrator = createCrossLab5x5Orchestrator({
    generateText: options.generateText,
    ...(options.readOnlySeatRunner ? { readOnlySeatRunner: options.readOnlySeatRunner } : {}),
    isLocalSeat: isCrossLabSeatLocal,
    isSeatModelAvailable: isCrossLabSeatAvailable,
    selectionForModel: (comparison, model, seatIndex) => {
      if (seatIndex !== undefined && comparison.models[seatIndex] === model) {
        return selectionFor(comparison, seatIndex);
      }
      const level = options.defaultReasoningLevel?.(model);
      return { ...parseComparisonModel(model), ...(level ? { options: { reasoningLevel: level } } : {}) };
    },
    now,
    loadComparison: load,
    updateTurn: async (comparisonId, turnId, mutate) => {
      await update(comparisonId, (current) => {
        if (!current.turns.some((turn) => turn.id === turnId)) return null;
        return {
          ...current,
          turns: current.turns.map((turn) => (turn.id === turnId ? mutate(turn) : turn)),
        };
      });
    },
  });

  async function claimRun(id: string): Promise<() => Promise<void>> {
    if (!/^[a-z0-9-]{8,64}$/u.test(id)) throw new ComparisonError("Unknown comparison.");
    await mkdir(dir, { recursive: true });
    try {
      return await acquireFileLock(`${fileOf(id)}.run`, [20, 40], 100, 300);
    } catch (error) {
      if (isOrvletFileLockTimeoutError(error)) {
        throw new ComparisonError("This comparison is already running in another window.");
      }
      throw error;
    }
  }

  async function runAutomaticChair(ref: CouncilWorkspaceRef, before: ModelComparison, turnId: string, controller: AbortController) {
    const config = before.councilConfig;
    if (!config?.autoRunChair || controller.signal.aborted) return;
    const current = await load(before.id);
    const turn = current.turns.find((candidate) => candidate.id === turnId);
    if (!turn || controller.signal.aborted) return;
    const base = { chairModel: config.chairModel, createdAt: now() };
    if (turn.answers.filter((answer) => answer.status === "done").length < 2) {
      await updateVerdict(before.id, turn.id, { ...base, status: "error", error: "A council needs at least two completed answers." });
      return;
    }
    await updateVerdict(before.id, turn.id, { ...base, status: "pending" });
    await runCouncilTurn(ref, before, turn, base.chairModel, base.createdAt, controller.signal, config);
  }

  async function readPresets(): Promise<ComparisonPreset[]> {
    try {
      const parsed = comparisonPresetsFileSchema.safeParse(JSON.parse(await readFile(join(dir, PRESETS_FILE), "utf8")));
      return parsed.success ? parsed.data.presets : [];
    } catch {
      return [];
    }
  }

  async function writePresets(presets: ComparisonPreset[]): Promise<ComparisonPreset[]> {
    await mkdir(dir, { recursive: true });
    const temporary = join(dir, `${PRESETS_FILE}.${randomUUID()}.tmp`);
    await writeFile(temporary, `${JSON.stringify({ version: 1, presets }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, join(dir, PRESETS_FILE));
    return presets;
  }

  async function allComparisons(): Promise<ModelComparison[]> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const comparisons: ModelComparison[] = [];
    for (const name of names) {
      if (!name.endsWith(".json") || name === PRESETS_FILE) continue;
      const comparison = await readFromDisk(name.slice(0, -".json".length)).catch(() => null);
      if (comparison) comparisons.push(comparison);
    }
    return comparisons;
  }

  function validateModels(mode: ModelComparisonMode, models: string[], config?: CouncilSessionConfig) {
    const draft = {
      version: 1 as const,
      id: "validation-only",
      title: "",
      mode,
      models,
      councilConfig: config,
      createdAt: 0,
      updatedAt: 0,
      revision: 0,
      turns: [],
    };
    const parsed = modelComparisonSchema.safeParse(draft);
    if (!parsed.success) throw new ComparisonError(parsed.error.issues[0]?.message ?? "Choose two to four different models.");
    return parsed.data.models;
  }

  return {
    onDidChangeComparison: changes.event,
    onDidChangeDecisionLedger: decisionLedger.onDidChangeDecisionLedger,

    async listComparisons() {
      const comparisons = await allComparisons();
      return comparisons.map(toModelComparisonSummary).sort((left, right) => right.updatedAt - left.updatedAt);
    },

    async getComparison({ comparisonId }) {
      try {
        return view(await load(comparisonId));
      } catch (error) {
        if (error instanceof ComparisonError) return null;
        throw error;
      }
    },

    async createComparison(params) {
      const { mode, models, reasoningLevels, title, origin, config } = parseParams(createComparisonParamsSchema, params);
      const chosen = validateModels(mode, models, config);
      if (config) validateCouncilModels(config);
      if (reasoningLevels && reasoningLevels.length !== chosen.length) {
        throw new ComparisonError("Give one reasoning level per model.");
      }
      const id = randomUUID();
      const created: ModelComparison = {
        version: 1,
        id,
        title: (title ?? "").trim().slice(0, MODEL_COMPARISON_TITLE_MAX),
        mode,
        models: chosen,
        ...(config ? { councilConfig: config } : {}),
        ...(reasoningLevels?.some((level) => level) ? { reasoningLevels: reasoningLevels.map((level) => level?.trim() || null) } : {}),
        createdAt: now(),
        updatedAt: now(),
        ...(origin ? { origin } : {}),
        revision: 0,
        turns: [],
      };
      return view(await serialized(id, () => persist(created, -1)));
    },

    async renameComparison(params) {
      const { comparisonId, title } = parseParams(renameComparisonParamsSchema, params);
      return view(
        await update(comparisonId, (current) => ({ ...current, title: title.trim().slice(0, MODEL_COMPARISON_TITLE_MAX) })),
      );
    },

    async deleteComparison({ comparisonId }) {
      running.get(comparisonId)?.controller.abort();
      councils.get(comparisonId)?.controller.abort();
      await load(comparisonId);
      await serialized(comparisonId, () => withFileLock(fileOf(comparisonId), async () => {
        await rm(fileOf(comparisonId), { force: true });
        known.delete(comparisonId);
      }));
      changes.fire({ comparisonId });
    },

    async sendPrompt(params) {
      const { comparisonId, prompt, workspacePath, workspaceIdentity, config } = parseParams(sendComparisonPromptParamsSchema, params);
      const text = prompt.trim();
      if (!text) throw new ComparisonError("Write a prompt first.");
      if (workspaceIdentity && isRemoteWorkspaceIdentity(workspaceIdentity.trim())) {
        throw new ComparisonError("Model comparisons run on this Mac only. Open a local project.");
      }
      if (running.has(comparisonId)) throw new ComparisonError("Wait for the current answers or stop them.");
      if (councils.has(comparisonId)) throw new ComparisonError("Wait for the chair or stop it.");
      // Claimed before the disk lock and the turn write.
      const controller = new AbortController();
      let finish: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      running.set(comparisonId, { controller, done });
      const ref = { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) };
      let releaseRun: (() => Promise<void>) | undefined;
      let before: ModelComparison | undefined;
      let turnId = "";
      let next: ModelComparison;
      try {
        releaseRun = await claimRun(comparisonId);
        next = await update(comparisonId, (current) => {
          const activeConfig = config ?? current.councilConfig;
          if (activeConfig) {
            assertCouncilWorkspace(current, ref);
            if (config) validateCouncilModels(config);
          }
          before = { ...current, councilConfig: activeConfig };
          const first = pickFirst() === 1 ? 1 : 0;
          const isCrossLab = activeConfig?.protocol === "cross-lab-5x5";
          const turn = {
            id: randomUUID(),
            prompt: text,
            createdAt: now(),
            ...(current.mode === "blind" ? { order: [first, 1 - first] } : {}),
            ...(activeConfig ? { councilConfig: activeConfig } : {}),
            ...(isCrossLab && activeConfig ? { crossLab5x5: createInitialCrossLabState(activeConfig) } : {}),
            answers: current.models.map((_, modelIndex) => ({ modelIndex, status: "pending" as const, text: "" })),
          };
          turnId = turn.id;
          return {
            ...current,
            title: current.title || comparisonTitleFromPrompt(text),
            ...(activeConfig ? { councilConfig: activeConfig, councilWorkspace: current.councilWorkspace ?? ref } : {}),
            turns: [...current.turns, turn],
          };
        });
      } catch (error) {
        await releaseRun?.();
        running.delete(comparisonId);
        finish();
        throw error;
      }
      const admitted = { before: before!, next, turnId };
      const isCrossLab = admitted.before.councilConfig?.protocol === "cross-lab-5x5";
      const runWork = isCrossLab && admitted.before.councilConfig
        ? crossLabOrchestrator.runFullOrWave1({
            ref,
            comparison: admitted.before,
            config: admitted.before.councilConfig,
            turnId: admitted.turnId,
            prompt: text,
            signal: controller.signal,
          })
        : runTurn(ref, admitted.before, admitted.turnId, text, controller)
            .then(() => runAutomaticChair(ref, admitted.before, admitted.turnId, controller));
      void runWork
        .catch((error) => logger.warn(undefined, "a comparison turn failed", { error: describe(error) }))
        .finally(async () => {
          await releaseRun?.();
          running.delete(comparisonId);
          finish();
          const latest = known.get(comparisonId);
          if (latest) changes.fire({ comparisonId, summary: toModelComparisonSummary(latest) });
        });
      return view(admitted.next);
    },

    async stopTurn({ comparisonId }) {
      running.get(comparisonId)?.controller.abort();
      const chair = councils.get(comparisonId);
      if (chair?.stopWithTurn) chair.controller.abort();
    },

    async vote(params) {
      const { comparisonId, turnId, verdict, note } = parseParams(voteComparisonParamsSchema, params);
      return view(
        await update(comparisonId, (current) => {
          if (current.mode !== "blind") throw new ComparisonError("Only blind comparisons are voted on.");
          const turn = current.turns.find((candidate) => candidate.id === turnId);
          if (!turn) throw new ComparisonError("Unknown turn.");
          if (turn.vote) throw new ComparisonError("This turn already has a vote.");
          if (!turn.answers.every((answer) => answer.status === "done")) {
            throw new ComparisonError("Vote when both answers are complete.");
          }
          const trimmed = note?.trim().slice(0, MODEL_COMPARISON_NOTE_MAX);
          const vote = { verdict, votedAt: now(), ...(trimmed ? { note: trimmed } : {}) };
          return {
            ...current,
            turns: current.turns.map((candidate) => (candidate.id === turnId ? { ...candidate, vote } : candidate)),
          };
        }),
      );
    },

    async runCouncil(params) {
      const { comparisonId, turnId, chairModel, workspacePath, workspaceIdentity, config, chairStrategy } = parseParams(runCouncilParamsSchema, params);
      const chair = comparisonModelIdSchema.safeParse(chairModel);
      if (!chair.success) throw new ComparisonError(chair.error.issues[0]?.message ?? "Choose a chair model.");
      if (workspaceIdentity && isRemoteWorkspaceIdentity(workspaceIdentity.trim())) {
        throw new ComparisonError("Model councils run on this Mac only. Open a local project.");
      }
      if (running.has(comparisonId)) throw new ComparisonError("Wait for the current answers or stop them.");
      if (councils.has(comparisonId)) throw new ComparisonError("A council is already running for this comparison.");
      // Claimed in the same step as the checks (before any await): a second run cannot pass them.
      let finish: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const councilController = new AbortController();
      const chairRun = { controller: councilController, done, stopWithTurn: Boolean(config), turnId };
      councils.set(comparisonId, chairRun);
      let before: ModelComparison | undefined;
      let admittedTurn: ComparisonTurn | undefined;
      let releaseRun: (() => Promise<void>) | undefined;
      let chairConfig: CouncilSessionConfig | undefined;
      const ref = { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) };
      const createdAt = now();
      let next: ModelComparison;
      try {
        releaseRun = await claimRun(comparisonId);
        next = await update(comparisonId, (current) => {
          const turn = current.turns.find((candidate) => candidate.id === turnId);
          if (!turn) throw new ComparisonError("Unknown turn.");
          if (current.mode === "blind" && !turn.vote) {
            throw new ComparisonError("Vote on this turn before running a council; the verdict names the models.");
          }
          if (turn.answers.some((answer) => answer.status === "pending")) {
            throw new ComparisonError("Wait for the current answers or stop them.");
          }
          if (turn.answers.filter((answer) => answer.status === "done").length < 2) {
            throw new ComparisonError("A council needs at least two completed answers.");
          }
          chairConfig = turn.councilConfig ?? config ?? turn.council?.chairConfig;
          chairRun.stopWithTurn = Boolean(chairConfig);
          if (chairConfig || current.councilConfig) assertCouncilWorkspace(current, ref);
          if (config && (config.seats.length !== current.models.length ||
            config.seats.some((seat, index) => seat.model !== current.models[index]))) {
            throw new ComparisonError("Council seats must match the comparison's models in order.");
          }
          if (config && turn.councilConfig && JSON.stringify(config) !== JSON.stringify(turn.councilConfig)) {
            throw new ComparisonError("Re-run the chair with this round's saved rubric and seats.");
          }
          before = current;
          admittedTurn = turn;
          // Re-running replaces the verdict; it is pending until the chair answers.
          const verdict: ComparisonCouncilVerdict = {
            status: "pending", chairModel: chair.data, createdAt,
            ...(chairConfig && !turn.councilConfig ? { chairConfig } : {}),
          };
          return {
            ...current,
            turns: current.turns.map((candidate) => (candidate.id === turnId ? { ...candidate, council: verdict } : candidate)),
          };
        });
      } catch (error) {
        await releaseRun?.();
        councils.delete(comparisonId);
        finish();
        throw error;
      }
      const admitted = { before: before!, turn: admittedTurn!, next };
      void runCouncilTurn(
        ref,
        admitted.before,
        admitted.turn,
        chair.data,
        createdAt,
        councilController.signal,
        chairConfig,
        chairStrategy,
      )
        .catch((error) => logger.warn(undefined, "a council run failed", { error: describe(error) }))
        .finally(async () => {
          await releaseRun?.();
          councils.delete(comparisonId);
          finish();
          const latest = known.get(comparisonId);
          if (latest) changes.fire({ comparisonId, summary: toModelComparisonSummary(latest) });
        });
      return view(admitted.next);
    },

    async leaderboard() {
      const votes = arenaVotes(await allComparisons());
      return { standings: arenaLeaderboard(votes), votes: [...votes].reverse() };
    },

    listPresets: readPresets,

    async savePreset(params) {
      const { name, mode, models } = parseParams(saveComparisonPresetParamsSchema, params);
      const chosen = validateModels(mode, models);
      const trimmed = name.trim().slice(0, 80);
      if (!trimmed) throw new ComparisonError("Name the preset.");
      const presets = (await readPresets()).filter((preset) => preset.name !== trimmed);
      return writePresets([...presets, { id: randomUUID(), name: trimmed, mode, models: chosen }]);
    },

    async deletePreset({ presetId }) {
      return writePresets((await readPresets()).filter((preset) => preset.id !== presetId));
    },

    async approveCrossLabBallot(params) {
      const { comparisonId, turnId, motions, workspacePath, workspaceIdentity } = parseParams(approveCrossLabBallotParamsSchema, params);
      if (workspaceIdentity && isRemoteWorkspaceIdentity(workspaceIdentity.trim())) {
        throw new ComparisonError("Model councils run on this Mac only. Open a local project.");
      }
      if (running.has(comparisonId) || councils.has(comparisonId)) {
        throw new ComparisonError("Wait for the current council step to finish or stop it.");
      }
      const ref = { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) };
      const controller = new AbortController();
      let finish: () => void = () => undefined;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      running.set(comparisonId, { controller, done });
      let releaseRun: (() => Promise<void>) | undefined;
      let loaded: ModelComparison | undefined;
      let turnPrompt = "";
      let activeConfig: CouncilSessionConfig | undefined;
      try {
        releaseRun = await claimRun(comparisonId);
        loaded = await load(comparisonId);
        assertCouncilWorkspace(loaded, ref);
        const turn = loaded.turns.find((candidate) => candidate.id === turnId);
        if (!turn?.crossLab5x5) throw new ComparisonError("Unknown 5x5 Cross-Lab Council turn.");
        activeConfig = turn.councilConfig ?? loaded.councilConfig;
        if (!activeConfig || activeConfig.protocol !== "cross-lab-5x5") {
          throw new ComparisonError("This session is not a 5x5 Cross-Lab Council.");
        }
        turnPrompt = turn.prompt;
        loaded = await update(comparisonId, (current) => ({
          ...current,
          turns: current.turns.map((t) =>
            t.id === turnId && t.crossLab5x5
              ? { ...t, crossLab5x5: { ...t.crossLab5x5, stage: "wave2_running", approvedMotions: motions } }
              : t,
          ),
        }));
      } catch (error) {
        await releaseRun?.();
        running.delete(comparisonId);
        finish();
        throw error;
      }
      void crossLabOrchestrator
        .runWave2AndTally({
          ref,
          comparison: loaded,
          config: activeConfig,
          turnId,
          prompt: turnPrompt,
          motions,
          signal: controller.signal,
        })
        .catch((error) => logger.warn(undefined, "Wave 2 council failed", { error: describe(error) }))
        .finally(async () => {
          await releaseRun?.();
          running.delete(comparisonId);
          finish();
          const latest = known.get(comparisonId);
          if (latest) changes.fire({ comparisonId, summary: toModelComparisonSummary(latest) });
        });
      return view(loaded);
    },

    async retryCrossLabSeat(params) {
      const { comparisonId, turnId, wave, seatId, useFallback, workspacePath, workspaceIdentity } = parseParams(retryCrossLabSeatParamsSchema, params);
      if (workspaceIdentity && isRemoteWorkspaceIdentity(workspaceIdentity.trim())) {
        throw new ComparisonError("Model councils run on this Mac only. Open a local project.");
      }
      if (running.has(comparisonId) || councils.has(comparisonId)) {
        throw new ComparisonError("Wait for the current council step to finish or stop it.");
      }
      const ref = { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) };
      const controller = new AbortController();
      let finish: () => void = () => undefined;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      running.set(comparisonId, { controller, done });
      let releaseRun: (() => Promise<void>) | undefined;
      let loaded: ModelComparison | undefined;
      let turnPrompt = "";
      let activeConfig: CouncilSessionConfig | undefined;
      try {
        releaseRun = await claimRun(comparisonId);
        loaded = await load(comparisonId);
        assertCouncilWorkspace(loaded, ref);
        const turn = loaded.turns.find((candidate) => candidate.id === turnId);
        if (!turn?.crossLab5x5) throw new ComparisonError("Unknown 5x5 Cross-Lab Council turn.");
        activeConfig = turn.councilConfig ?? loaded.councilConfig;
        if (!activeConfig || activeConfig.protocol !== "cross-lab-5x5") {
          throw new ComparisonError("This session is not a 5x5 Cross-Lab Council.");
        }
        turnPrompt = turn.prompt;
      } catch (error) {
        await releaseRun?.();
        running.delete(comparisonId);
        finish();
        throw error;
      }
      void crossLabOrchestrator
        .retrySingleSeat({
          ref,
          comparison: loaded,
          config: activeConfig,
          turnId,
          prompt: turnPrompt,
          wave,
          seatId,
          useFallback,
          signal: controller.signal,
        })
        .catch((error) => logger.warn(undefined, "single-seat retry failed", { error: describe(error) }))
        .finally(async () => {
          await releaseRun?.();
          running.delete(comparisonId);
          finish();
          const latest = known.get(comparisonId);
          if (latest) changes.fire({ comparisonId, summary: toModelComparisonSummary(latest) });
        });
      return view(loaded);
    },

    async ratifyCrossLabDecision(params) {
      const { comparisonId, turnId, supersedesDecisionId, workspacePath, workspaceIdentity } = parseParams(ratifyCrossLabDecisionParamsSchema, params);
      const ref = { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) };
      const ratifyKey = `${comparisonId}:${turnId}`;
      const inflight = ratifying.get(ratifyKey);
      if (inflight) return inflight;
      const runRatify = (async () => {
        const current = await load(comparisonId);
        assertCouncilWorkspace(current, ref);
        const turn = current.turns.find((candidate) => candidate.id === turnId);
        const state = turn?.crossLab5x5;
        if (!turn || !state?.ratification) {
          throw new ComparisonError("Complete Wave 2 and tallying before ratifying a decision.");
        }
        if (state.ratification.decisionId) {
          const existing = await decisionLedger.get(ref, state.ratification.decisionId);
          if (existing) return existing;
        }
        const entry = await decisionLedger.record(ref, {
          workspacePath: ref.workspacePath,
          ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
          councilSessionId: current.id,
          turnId,
          title: (current.title || comparisonTitleFromPrompt(turn.prompt)).slice(0, 160),
          status: deriveDecisionStatus(state.ratification.motionTallies),
          chairModel: state.ratification.chairModel,
          roster: state.wave1.map((seat) => ({
            seatId: seat.seatId,
            title: seat.title,
            configuredModel: seat.configuredModel,
            resolvedModel: seat.resolvedModel,
            ...(seat.usedFallback ? { usedFallback: true } : {}),
            ...(seat.taskId ? { taskId: seat.taskId } : {}),
          })),
          motions: state.ratification.motionTallies,
          actionPlan: state.ratification.actionPlan,
          ...(state.ratification.telemetry ? { telemetry: state.ratification.telemetry } : {}),
          ...(state.ratification.minoritySentinel ? { minoritySentinel: state.ratification.minoritySentinel } : {}),
          ...(supersedesDecisionId ? { supersedesDecisionId } : {}),
        });
        await update(comparisonId, (latest) => {
          const target = latest.turns.find((t) => t.id === turnId);
          if (!target?.crossLab5x5?.ratification || target.crossLab5x5.ratification.decisionId === entry.decisionId) {
            return null;
          }
          return {
            ...latest,
            turns: latest.turns.map((t) =>
              t.id === turnId && t.crossLab5x5?.ratification
                ? {
                    ...t,
                    crossLab5x5: {
                      ...t.crossLab5x5,
                      ratification: { ...t.crossLab5x5.ratification, decisionId: entry.decisionId },
                    },
                  }
                : t,
            ),
          };
        });
        return entry;
      })();
      ratifying.set(ratifyKey, runRatify);
      try {
        return await runRatify;
      } finally {
        if (ratifying.get(ratifyKey) === runRatify) ratifying.delete(ratifyKey);
      }
    },

    async listDecisions(params) {
      const ref = parseParams(decisionLedgerWorkspaceParamsSchema, params);
      return decisionLedger.list(ref);
    },

    async getDecision(params) {
      const { decisionId, ...ref } = parseParams(getDecisionParamsSchema, params);
      return decisionLedger.get(ref, decisionId);
    },

    async supersedeDecision(params) {
      const { decisionId, supersededByDecisionId, ...ref } = parseParams(supersedeDecisionParamsSchema, params);
      return decisionLedger.supersede(ref, decisionId, supersededByDecisionId);
    },

    async exportDecisionLedgerMarkdown(params) {
      const ref = parseParams(decisionLedgerWorkspaceParamsSchema, params);
      return decisionLedger.exportMarkdown(ref);
    },

    async exportDecisionClaimCapsule(params) {
      const { decisionId, candidateRevision, rerunCommand, ...ref } = parseParams(exportDecisionClaimCapsuleParamsSchema, params);
      return decisionLedger.exportClaimCapsule(ref, decisionId, { candidateRevision, rerunCommand });
    },

    disposeAll() {
      for (const entry of running.values()) entry.controller.abort();
      for (const entry of councils.values()) entry.controller.abort();
    },

    async whenIdle(comparisonId: string) {
      await running.get(comparisonId)?.done;
      await councils.get(comparisonId)?.done;
    },
  };
}
