// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Top-level two-wave 5x5 Cross-Lab Council orchestrator (specs/cross-lab-5x5-council.md).
import {
  comparisonBatches,
  seatIdOf,
  type CouncilSessionConfig,
  type CouncilWorkspaceRef,
  type CrossLabMotion,
  type CrossLabWave2Ballot,
  type ModelComparison,
} from "@orvlet/shared/model-comparisons";
import { parseComparisonModel } from "./modelComparisonRequests.js";
import {
  createInitialCrossLabState,
  runCrossLabFaultLineSynthesis,
  runCrossLabWave1Seat,
  type CrossLabOrchestratorDeps,
} from "./crossLab5x5Wave1.js";
import { runCrossLabTallyAndActionPlan, runCrossLabWave2Seat } from "./crossLab5x5Wave2.js";

export { createInitialCrossLabState, type CrossLabOrchestratorDeps };

export function isLocalExternalAgentHeuristic(model: string): boolean {
  const { providerId } = parseComparisonModel(model);
  return providerId === "orvlet-engine" || providerId === "ollama" || providerId === "lmstudio" || providerId === "mlx";
}

export function createCrossLab5x5Orchestrator(deps: CrossLabOrchestratorDeps) {
  async function runWave2AndTally(params: {
    ref: CouncilWorkspaceRef;
    comparison: ModelComparison;
    config: CouncilSessionConfig;
    turnId: string;
    prompt: string;
    motions: readonly CrossLabMotion[];
    signal: AbortSignal;
  }): Promise<void> {
    const { ref, comparison, config, turnId, prompt, motions, signal } = params;
    const latest = await deps.loadComparison(comparison.id);
    const turn = latest.turns.find((t) => t.id === turnId);
    const state = turn?.crossLab5x5;
    if (!turn || !state) return;

    const initialWave2: CrossLabWave2Ballot[] = config.seats.map((seat, seatIndex) => {
      const seatId = seatIdOf(seat, seatIndex);
      const w1 = state.wave1.find((entry) => entry.seatId === seatId);
      return {
        seatId,
        seatIndex,
        resolvedModel: w1?.resolvedModel ?? seat.model,
        ...(w1?.taskId ? { taskId: w1.taskId } : {}),
        status: "pending",
        rawText: "",
        peerCrossExam: [],
        votes: [],
      };
    });

    await deps.updateTurn(comparison.id, turnId, (t) => ({
      ...t,
      crossLab5x5: {
        ...(t.crossLab5x5 ?? state),
        stage: "wave2_running",
        approvedMotions: [...motions],
        wave2: initialWave2,
      },
    }));

    const refreshed = (await deps.loadComparison(comparison.id)).turns.find((t) => t.id === turnId)?.crossLab5x5 ?? state;
    const indexes = config.seats.map((_, index) => index);
    const batches = comparisonBatches(indexes, (index) => {
      const w1 = refreshed.wave1[index];
      const model = w1?.resolvedModel ?? config.seats[index]!.model;
      return deps.isLocalSeat(model, config.seats[index]);
    });

    for (const batch of batches) {
      await Promise.all(
        batch.map((seatIndex) =>
          runCrossLabWave2Seat(deps, { ref, comparison, config, turnId, prompt, state: refreshed, motions, seatIndex, signal }),
        ),
      );
    }

    if (signal.aborted) {
      await deps.updateTurn(comparison.id, turnId, (t) => ({
        ...t,
        crossLab5x5: { ...(t.crossLab5x5 ?? refreshed), stage: "cancelled" },
      }));
      return;
    }

    await runCrossLabTallyAndActionPlan(deps, { ref, comparison, config, turnId, prompt, signal });
  }

  return {
    async runFullOrWave1(params: {
      ref: CouncilWorkspaceRef;
      comparison: ModelComparison;
      config: CouncilSessionConfig;
      turnId: string;
      prompt: string;
      signal: AbortSignal;
    }): Promise<void> {
      const { ref, comparison, config, turnId, prompt, signal } = params;
      const indexes = config.seats.map((_, index) => index);
      const batches = comparisonBatches(indexes, (index) =>
        deps.isLocalSeat(config.seats[index]!.model, config.seats[index]),
      );
      for (const batch of batches) {
        await Promise.all(
          batch.map((seatIndex) =>
            runCrossLabWave1Seat(deps, { ref, comparison, config, turnId, prompt, seatIndex, signal }),
          ),
        );
      }
      if (signal.aborted) {
        await deps.updateTurn(comparison.id, turnId, (t) => ({
          ...t,
          crossLab5x5: t.crossLab5x5 ? { ...t.crossLab5x5, stage: "cancelled" } : undefined,
        }));
        return;
      }
      const motions = await runCrossLabFaultLineSynthesis(deps, { ref, comparison, config, turnId, prompt, signal });
      if (motions && config.autoAdvanceWave2 && !signal.aborted) {
        await runWave2AndTally({ ref, comparison, config, turnId, prompt, motions, signal });
      }
    },

    runWave2AndTally,

    async retrySingleSeat(params: {
      ref: CouncilWorkspaceRef;
      comparison: ModelComparison;
      config: CouncilSessionConfig;
      turnId: string;
      prompt: string;
      wave: 1 | 2;
      seatId: string;
      useFallback?: boolean;
      signal: AbortSignal;
    }): Promise<void> {
      const seatIndex = params.config.seats.findIndex((seat, index) => seatIdOf(seat, index) === params.seatId);
      if (seatIndex < 0) return;
      if (params.wave === 1) {
        await runCrossLabWave1Seat(deps, {
          ref: params.ref, comparison: params.comparison, config: params.config,
          turnId: params.turnId, prompt: params.prompt, seatIndex,
          signal: params.signal, forceFallback: params.useFallback,
        });
        return;
      }
      const latest = await deps.loadComparison(params.comparison.id);
      const state = latest.turns.find((t) => t.id === params.turnId)?.crossLab5x5;
      const motions = state?.approvedMotions ?? state?.faultLineSynthesis?.motions ?? [];
      if (!state || motions.length === 0) return;
      await runCrossLabWave2Seat(deps, {
        ref: params.ref, comparison: params.comparison, config: params.config,
        turnId: params.turnId, prompt: params.prompt, state, motions, seatIndex, signal: params.signal,
      });
      await runCrossLabTallyAndActionPlan(deps, {
        ref: params.ref, comparison: params.comparison, config: params.config,
        turnId: params.turnId, prompt: params.prompt, signal: params.signal,
      });
    },
  };
}
