// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Wave 1 blind execution & Chair Fault-Line synthesis for 5x5 Cross-Lab Council.
import {
  CROSS_LAB_DEFAULT_QUORUM,
  MODEL_COMPARISON_MAX_OUTPUT_TOKENS,
  MODEL_COMPARISON_REQUEST_TIMEOUT_MS,
  MODEL_COUNCIL_QUERY_SOURCE,
  buildCrossLabFaultLinePrompt,
  buildCrossLabWave1Prompt,
  parseCrossLabFaultLineReply,
  seatIdOf,
  seatTitleOf,
  type ComparisonAnswer,
  type ComparisonTurn,
  type CouncilSeatConfig,
  type CouncilSessionConfig,
  type CouncilWorkspaceRef,
  type CrossLabMotion,
  type CrossLabTurnState,
  type CrossLabWave1SeatResult,
  type ModelComparison,
} from "@orvlet/shared/model-comparisons";
import { extractCouncilTrajectorySummaries } from "./councilTrajectory.js";
import {
  describe,
  reportedUsage,
  type ModelComparisonTextGenerator,
} from "./modelComparisonRequests.js";
import type { ReadOnlyCouncilSeatRunner } from "./readOnlyCouncilSeatRunner.js";

export interface CrossLabOrchestratorDeps {
  generateText: ModelComparisonTextGenerator["generateText"];
  readOnlySeatRunner?: ReadOnlyCouncilSeatRunner;
  isLocalSeat: (model: string, seat?: CouncilSeatConfig) => boolean;
  isSeatModelAvailable: (model: string, executionMode: "text-only" | "read-only-agent") => boolean;
  selectionForModel: (comparison: ModelComparison, model: string, seatIndex?: number) => {
    providerId: string;
    modelId: string;
    options?: { reasoningLevel: string };
  };
  now: () => number;
  loadComparison: (id: string) => Promise<ModelComparison>;
  updateTurn: (
    comparisonId: string,
    turnId: string,
    mutate: (turn: ComparisonTurn) => ComparisonTurn,
  ) => Promise<void>;
}

export function createInitialCrossLabState(config: CouncilSessionConfig): CrossLabTurnState {
  const executionMode = config.executionMode ?? "read-only-agent";
  const votingSeats = config.seats.filter((seat) => !seat.nonVoting).length;
  const quorum = Math.min(votingSeats, config.quorum ?? Math.min(CROSS_LAB_DEFAULT_QUORUM, votingSeats));
  return {
    stage: "wave1_running",
    executionMode,
    quorum: Math.max(2, quorum),
    wave1: config.seats.map((seat, seatIndex) => ({
      seatId: seatIdOf(seat, seatIndex),
      seatIndex,
      title: seatTitleOf(seat, seatIndex),
      configuredModel: seat.model,
      resolvedModel: seat.model,
      status: "pending",
      text: "",
    })),
  };
}

export async function executeCrossLabSeatAttempt(
  deps: CrossLabOrchestratorDeps,
  params: {
    ref: CouncilWorkspaceRef;
    comparison: ModelComparison;
    seat: CouncilSeatConfig;
    seatIndex: number;
    model: string;
    executionMode: "text-only" | "read-only-agent";
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
    existingTaskId?: string;
    signal: AbortSignal;
  },
): Promise<{ text: string; taskId?: string; filesInspected?: string[]; durationMs: number; inputTokens?: number; outputTokens?: number }> {
  const started = deps.now();
  const selection = deps.selectionForModel(params.comparison, params.model, params.seatIndex);
  if (params.executionMode === "read-only-agent" && deps.readOnlySeatRunner) {
    const prompt = params.existingTaskId
      ? params.messages.at(-1)?.content ?? ""
      : params.messages.map((m) => (m.role === "system" ? `${m.content}\n\n---` : m.content)).join("\n\n");
    const result = await deps.readOnlySeatRunner({
      workspacePath: params.ref.workspacePath,
      ...(params.ref.workspaceIdentity ? { workspaceIdentity: params.ref.workspaceIdentity } : {}),
      ...(params.comparison.origin ? { parentTaskId: params.comparison.origin.sessionId } : {}),
      selection,
      ...(params.seat.agentProfile ? { agentProfile: params.seat.agentProfile } : {}),
      ...(params.existingTaskId ? { existingTaskId: params.existingTaskId } : {}),
      prompt,
      signal: params.signal,
    });
    return {
      text: result.text,
      taskId: result.taskId,
      filesInspected: result.filesInspected,
      ...reportedUsage(result, Math.max(0, deps.now() - started)),
    };
  }
  const result = await deps.generateText({
    workspacePath: params.ref.workspacePath,
    ...(params.ref.workspaceIdentity ? { workspaceIdentity: params.ref.workspaceIdentity } : {}),
    ...(params.comparison.origin ? { parentTaskId: params.comparison.origin.sessionId } : {}),
    selection,
    messages: params.messages,
    querySource: MODEL_COUNCIL_QUERY_SOURCE,
    maxOutputTokens: MODEL_COMPARISON_MAX_OUTPUT_TOKENS,
    requestTimeoutMs: MODEL_COMPARISON_REQUEST_TIMEOUT_MS,
    signal: params.signal,
  });
  return {
    text: typeof result.text === "string" ? result.text : "",
    ...reportedUsage(result, Math.max(0, deps.now() - started)),
  };
}

export async function runCrossLabWave1Seat(
  deps: CrossLabOrchestratorDeps,
  params: {
    ref: CouncilWorkspaceRef;
    comparison: ModelComparison;
    config: CouncilSessionConfig;
    turnId: string;
    prompt: string;
    seatIndex: number;
    signal: AbortSignal;
    forceFallback?: boolean;
  },
): Promise<void> {
  const { ref, comparison, config, turnId, prompt, seatIndex, signal, forceFallback } = params;
  const seat = config.seats[seatIndex]!;
  const seatId = seatIdOf(seat, seatIndex);
  const title = seatTitleOf(seat, seatIndex);
  const executionMode = config.executionMode ?? "read-only-agent";

  const persistSeat = async (result: CrossLabWave1SeatResult) => {
    const legacyAnswer: ComparisonAnswer = {
      modelIndex: seatIndex,
      status: result.status,
      text: result.text,
      ...(result.error ? { error: result.error } : {}),
      ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
      ...(result.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}),
      ...(result.outputTokens !== undefined ? { outputTokens: result.outputTokens } : {}),
    };
    await deps.updateTurn(comparison.id, turnId, (turn) => {
      const currentState = turn.crossLab5x5 ?? createInitialCrossLabState(config);
      return {
        ...turn,
        answers: turn.answers.map((a) => (a.modelIndex === seatIndex ? legacyAnswer : a)),
        crossLab5x5: {
          ...currentState,
          wave1: currentState.wave1.map((entry) => (entry.seatId === seatId ? result : entry)),
        },
      };
    });
  };

  if (signal.aborted) {
    await persistSeat({ seatId, seatIndex, title, configuredModel: seat.model, resolvedModel: seat.model, status: "error", text: "", error: "Stopped" });
    return;
  }

  const candidates: Array<{ model: string; usedFallback: boolean }> = [];
  if (!forceFallback) candidates.push({ model: seat.model, usedFallback: false });
  if (seat.fallbackModel && seat.fallbackModel !== seat.model) {
    candidates.push({ model: seat.fallbackModel, usedFallback: true });
  }
  if (candidates.length === 0) candidates.push({ model: seat.model, usedFallback: false });

  const messages = buildCrossLabWave1Prompt(prompt, seat, seatIndex, config.seats.length, executionMode);
  let lastError = "Model not configured";
  let lastModel = candidates[0]!.model;
  let lastUsedFallback = candidates[0]!.usedFallback;

  for (const candidate of candidates) {
    lastModel = candidate.model;
    lastUsedFallback = candidate.usedFallback;
    if (!deps.isSeatModelAvailable(candidate.model, executionMode)) {
      lastError = `Model or agent "${candidate.model}" is not configured or unavailable for ${executionMode}.`;
      continue;
    }
    try {
      const output = await executeCrossLabSeatAttempt(deps, {
        ref, comparison, seat, seatIndex, model: candidate.model, executionMode, messages, signal,
      });
      if (signal.aborted) {
        await persistSeat({ seatId, seatIndex, title, configuredModel: seat.model, resolvedModel: candidate.model, ...(candidate.usedFallback ? { usedFallback: true } : {}), status: "error", text: "", error: "Stopped" });
        return;
      }
      await persistSeat({
        seatId, seatIndex, title,
        configuredModel: seat.model,
        resolvedModel: candidate.model,
        ...(candidate.usedFallback ? { usedFallback: true } : {}),
        ...(output.taskId ? { taskId: output.taskId } : {}),
        status: "done",
        text: output.text,
        ...(output.filesInspected?.length ? { filesInspected: output.filesInspected } : {}),
        durationMs: output.durationMs,
        ...(output.inputTokens !== undefined ? { inputTokens: output.inputTokens } : {}),
        ...(output.outputTokens !== undefined ? { outputTokens: output.outputTokens } : {}),
      });
      return;
    } catch (error) {
      if (signal.aborted) {
        await persistSeat({ seatId, seatIndex, title, configuredModel: seat.model, resolvedModel: candidate.model, ...(candidate.usedFallback ? { usedFallback: true } : {}), status: "error", text: "", error: "Stopped" });
        return;
      }
      lastError = describe(error).slice(0, 2000);
    }
  }

  await persistSeat({
    seatId, seatIndex, title, configuredModel: seat.model, resolvedModel: lastModel,
    ...(lastUsedFallback ? { usedFallback: true } : {}),
    status: "error", text: "", error: lastError,
  });
}

export async function runCrossLabFaultLineSynthesis(
  deps: CrossLabOrchestratorDeps,
  params: {
    ref: CouncilWorkspaceRef;
    comparison: ModelComparison;
    config: CouncilSessionConfig;
    turnId: string;
    prompt: string;
    signal: AbortSignal;
  },
): Promise<CrossLabMotion[] | null> {
  const { ref, comparison, config, turnId, prompt, signal } = params;
  const latest = await deps.loadComparison(comparison.id);
  const turn = latest.turns.find((t) => t.id === turnId);
  const state = turn?.crossLab5x5;
  if (!turn || !state) return null;

  const trajectorySummaries = extractCouncilTrajectorySummaries(turn.answers, comparison.models);
  const completedCount = state.wave1.filter((seat) => seat.status === "done").length;
  if (completedCount < Math.min(2, state.quorum)) {
    await deps.updateTurn(comparison.id, turnId, (t) => ({
      ...t,
      crossLab5x5: {
        ...(t.crossLab5x5 ?? state),
        stage: signal.aborted ? "cancelled" : "error",
        trajectorySummaries,
        error: signal.aborted
          ? "Council stopped during Wave 1."
          : `Only ${completedCount} seat(s) completed Wave 1; at least ${Math.min(2, state.quorum)} are required before synthesis.`,
      },
    }));
    return null;
  }

  const started = deps.now();
  await deps.updateTurn(comparison.id, turnId, (t) => ({
    ...t,
    crossLab5x5: {
      ...(t.crossLab5x5 ?? state),
      stage: "fault_line_synthesis",
      trajectorySummaries,
      faultLineSynthesis: {
        status: "pending", chairModel: config.chairModel,
        consensusPoints: [], faultLines: [], motions: [], createdAt: started,
      },
    },
  }));

  try {
    const result = await deps.generateText({
      workspacePath: ref.workspacePath,
      ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
      ...(comparison.origin ? { parentTaskId: comparison.origin.sessionId } : {}),
      selection: deps.selectionForModel(comparison, config.chairModel),
      messages: [{ role: "user", content: buildCrossLabFaultLinePrompt(prompt, config.seats, state.wave1, config.initialMotions) }],
      querySource: MODEL_COUNCIL_QUERY_SOURCE,
      maxOutputTokens: MODEL_COMPARISON_MAX_OUTPUT_TOKENS,
      requestTimeoutMs: MODEL_COMPARISON_REQUEST_TIMEOUT_MS,
      signal,
    });
    const usage = reportedUsage(result, Math.max(0, deps.now() - started));
    const validSeatIds = config.seats.map((seat, index) => seatIdOf(seat, index));
    const parsed = parseCrossLabFaultLineReply(typeof result.text === "string" ? result.text : "", validSeatIds);
    const motions = parsed?.motions ?? (config.initialMotions?.length
      ? [...config.initialMotions]
      : [{
          id: "M1",
          title: "Adopt primary council recommendation",
          proposal: prompt.slice(0, 400),
          acceptanceGates: ["Verify all Wave-1 evidence citations and automated checks pass."],
          killSwitches: ["Halt if any seat surfaces an unresolved correctness regression."],
          votingRule: "majority" as const,
        }]);
    await deps.updateTurn(comparison.id, turnId, (t) => ({
      ...t,
      crossLab5x5: {
        ...(t.crossLab5x5 ?? state),
        stage: config.autoAdvanceWave2 ? "wave2_running" : "awaiting_ballot_approval",
        faultLineSynthesis: {
          status: "done",
          chairModel: config.chairModel,
          consensusPoints: parsed?.consensusPoints ?? ["Chair returned unstructured fault lines; fallback motion seeded for review."],
          faultLines: parsed?.faultLines ?? [],
          motions,
          ...usage,
          createdAt: started,
        },
      },
    }));
    return motions;
  } catch (error) {
    await deps.updateTurn(comparison.id, turnId, (t) => ({
      ...t,
      crossLab5x5: {
        ...(t.crossLab5x5 ?? state),
        stage: signal.aborted ? "cancelled" : "error",
        faultLineSynthesis: {
          status: "error", chairModel: config.chairModel, consensusPoints: [], faultLines: [], motions: [],
          error: signal.aborted ? "Stopped" : describe(error).slice(0, 2000),
          durationMs: Math.max(0, deps.now() - started), createdAt: started,
        },
        error: signal.aborted ? "Stopped" : describe(error).slice(0, 2000),
      },
    }));
    return null;
  }
}
