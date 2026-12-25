// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Wave 2 cross-examination ballot execution, deterministic tallying, and action-plan ratification.
import {
  MODEL_COMPARISON_MAX_OUTPUT_TOKENS,
  MODEL_COMPARISON_REQUEST_TIMEOUT_MS,
  MODEL_COUNCIL_QUERY_SOURCE,
  buildCrossLabActionPlanPrompt,
  buildCrossLabBallotRepairPrompt,
  buildCrossLabWave1Prompt,
  buildCrossLabWave2BallotPrompt,
  parseCrossLabWave2Ballot,
  seatIdOf,
  seatTitleOf,
  tallyCrossLabMotions,
  type ComparisonCouncilVerdict,
  type CouncilSessionConfig,
  type CouncilWorkspaceRef,
  type CrossLabMotion,
  type CrossLabTurnState,
  type CrossLabWave2Ballot,
  type ModelComparison,
  type PeerWave1Summary,
} from "@orvlet/shared/model-comparisons";
import { computeCouncilTelemetry } from "./councilKish.js";
import { scoreMinoritySentinel } from "./councilMinoritySentinel.js";
import { describe, reportedUsage } from "./modelComparisonRequests.js";
import { executeCrossLabSeatAttempt, type CrossLabOrchestratorDeps } from "./crossLab5x5Wave1.js";

export async function runCrossLabWave2Seat(
  deps: CrossLabOrchestratorDeps,
  params: {
    ref: CouncilWorkspaceRef;
    comparison: ModelComparison;
    config: CouncilSessionConfig;
    turnId: string;
    prompt: string;
    state: CrossLabTurnState;
    motions: readonly CrossLabMotion[];
    seatIndex: number;
    signal: AbortSignal;
  },
): Promise<void> {
  const { ref, comparison, config, turnId, prompt, state, motions, seatIndex, signal } = params;
  const seat = config.seats[seatIndex]!;
  const seatId = seatIdOf(seat, seatIndex);
  const title = seatTitleOf(seat, seatIndex);
  const wave1Seat = state.wave1.find((entry) => entry.seatId === seatId);
  const resolvedModel = wave1Seat?.resolvedModel ?? seat.model;

  const persistBallot = async (ballot: CrossLabWave2Ballot) => {
    await deps.updateTurn(comparison.id, turnId, (t) => {
      const cur = t.crossLab5x5 ?? state;
      const existing = cur.wave2 ?? [];
      const has = existing.some((b) => b.seatId === seatId);
      return {
        ...t,
        crossLab5x5: {
          ...cur,
          wave2: has ? existing.map((b) => (b.seatId === seatId ? ballot : b)) : [...existing, ballot],
        },
      };
    });
  };

  if (!wave1Seat || wave1Seat.status !== "done") {
    await persistBallot({
      seatId, seatIndex, resolvedModel, ...(wave1Seat?.taskId ? { taskId: wave1Seat.taskId } : {}),
      status: "error", rawText: "", peerCrossExam: [], votes: [],
      error: "Skipped Wave 2 because Wave 1 did not complete.",
    });
    return;
  }
  if (signal.aborted) {
    await persistBallot({
      seatId, seatIndex, resolvedModel, ...(wave1Seat.taskId ? { taskId: wave1Seat.taskId } : {}),
      status: "error", rawText: "", peerCrossExam: [], votes: [], error: "Stopped",
    });
    return;
  }

  const summaryBySeat = new Map((state.trajectorySummaries ?? []).map((s) => [s.seatId, s]));
  const peers: PeerWave1Summary[] = state.wave1
    .filter((entry) => entry.seatId !== seatId)
    .map((entry) => {
      const summary = summaryBySeat.get(`seat-${entry.seatIndex}`);
      const concise = summary
        ? [summary.coreHypothesis, ...summary.keyClaims.slice(0, 3), ...summary.unresolvedRisks.slice(0, 2).map((r) => `Risk: ${r}`)].join(" | ")
        : entry.text.slice(0, 900);
      return { seatId: entry.seatId, title: entry.title, status: entry.status === "done" ? "done" : "error", summary: concise };
    });

  const ballotPrompt = buildCrossLabWave2BallotPrompt(
    prompt,
    { seatId, title, nonVoting: seat.nonVoting },
    peers,
    state.faultLineSynthesis?.consensusPoints ?? [],
    state.faultLineSynthesis?.faultLines ?? [],
    motions,
  );
  const wave1Messages = buildCrossLabWave1Prompt(prompt, seat, seatIndex, config.seats.length, state.executionMode);
  const peerIds = peers.map((p) => p.seatId);
  const motionIds = motions.map((m) => m.id);
  const started = deps.now();
  let totalIn = 0;
  let totalOut = 0;
  let hasIn = false;
  let hasOut = false;

  try {
    const attempt1 = await executeCrossLabSeatAttempt(deps, {
      ref, comparison, seat, seatIndex, model: resolvedModel, executionMode: state.executionMode,
      messages: [...wave1Messages, { role: "assistant", content: wave1Seat.text }, { role: "user", content: ballotPrompt }],
      ...(wave1Seat.taskId ? { existingTaskId: wave1Seat.taskId } : {}),
      signal,
    });
    if (attempt1.inputTokens !== undefined) { totalIn += attempt1.inputTokens; hasIn = true; }
    if (attempt1.outputTokens !== undefined) { totalOut += attempt1.outputTokens; hasOut = true; }

    let parsed = parseCrossLabWave2Ballot(attempt1.text, peerIds, motionIds);
    let rawText = attempt1.text;
    let retriedSchemaRepair = false;

    if (!parsed.ok && !signal.aborted) {
      retriedSchemaRepair = true;
      const repairPrompt = buildCrossLabBallotRepairPrompt(parsed.reason, peerIds, motionIds);
      const attempt2 = await executeCrossLabSeatAttempt(deps, {
        ref, comparison, seat, seatIndex, model: resolvedModel, executionMode: state.executionMode,
        messages: [
          ...wave1Messages,
          { role: "assistant", content: wave1Seat.text },
          { role: "user", content: ballotPrompt },
          { role: "assistant", content: attempt1.text },
          { role: "user", content: repairPrompt },
        ],
        ...(attempt1.taskId ?? wave1Seat.taskId ? { existingTaskId: attempt1.taskId ?? wave1Seat.taskId } : {}),
        signal,
      });
      if (attempt2.inputTokens !== undefined) { totalIn += attempt2.inputTokens; hasIn = true; }
      if (attempt2.outputTokens !== undefined) { totalOut += attempt2.outputTokens; hasOut = true; }
      rawText = attempt2.text;
      parsed = parseCrossLabWave2Ballot(attempt2.text, peerIds, motionIds);
    }

    const usageFields = {
      durationMs: Math.max(0, deps.now() - started),
      ...(hasIn ? { inputTokens: totalIn } : {}),
      ...(hasOut ? { outputTokens: totalOut } : {}),
    };
    const taskId = attempt1.taskId ?? wave1Seat.taskId;
    if (parsed.ok) {
      await persistBallot({
        seatId, seatIndex, resolvedModel, ...(taskId ? { taskId } : {}),
        status: "done", rawText, peerCrossExam: parsed.peerCrossExam, votes: parsed.votes,
        ...(retriedSchemaRepair ? { retriedSchemaRepair: true } : {}),
        ...usageFields,
      });
    } else {
      await persistBallot({
        seatId, seatIndex, resolvedModel, ...(taskId ? { taskId } : {}),
        status: "invalid_ballot", rawText, peerCrossExam: [], votes: [],
        retriedSchemaRepair: true, error: parsed.reason, ...usageFields,
      });
    }
  } catch (error) {
    await persistBallot({
      seatId, seatIndex, resolvedModel, ...(wave1Seat.taskId ? { taskId: wave1Seat.taskId } : {}),
      status: "error", rawText: "", peerCrossExam: [], votes: [],
      error: signal.aborted ? "Stopped" : describe(error).slice(0, 2000),
      durationMs: Math.max(0, deps.now() - started),
    });
  }
}

export async function runCrossLabTallyAndActionPlan(
  deps: CrossLabOrchestratorDeps,
  params: {
    ref: CouncilWorkspaceRef;
    comparison: ModelComparison;
    config: CouncilSessionConfig;
    turnId: string;
    prompt: string;
    signal: AbortSignal;
  },
): Promise<void> {
  const { ref, comparison, config, turnId, prompt, signal } = params;
  const latest = await deps.loadComparison(comparison.id);
  const turn = latest.turns.find((t) => t.id === turnId);
  const state = turn?.crossLab5x5;
  if (!turn || !state) return;

  const motions = state.approvedMotions ?? state.faultLineSynthesis?.motions ?? [];
  const ballots = state.wave2 ?? [];
  const votingSeatIds = config.seats
    .map((seat, index) => ({ seat, seatId: seatIdOf(seat, index) }))
    .filter(({ seat }) => !seat.nonVoting)
    .map(({ seatId }) => seatId);

  const { tallies, overallStatus } = tallyCrossLabMotions(motions, ballots, state.quorum, votingSeatIds);
  const completedWave1 = state.wave1.filter((s) => s.status === "done");
  const summaryBySeat = new Map((state.trajectorySummaries ?? []).map((s) => [s.seatId, s]));
  const seatInputs = completedWave1.map((seat) => ({
    seatId: seat.seatId,
    modelId: seat.resolvedModel,
    text: `${seat.text}\n${ballots.find((b) => b.seatId === seat.seatId)?.rawText ?? ""}`,
    nonVoting: config.seats[seat.seatIndex]?.nonVoting,
    ...(summaryBySeat.get(`seat-${seat.seatIndex}`) ? { summary: summaryBySeat.get(`seat-${seat.seatIndex}`) } : {}),
  }));
  const telemetry = seatInputs.length >= 1
    ? computeCouncilTelemetry({ seats: seatInputs, chairStrategy: config.chairStrategy ?? "single-pass" })
    : undefined;
  const minoritySentinel = seatInputs.length >= 2 && telemetry?.pairwiseCorrelationMatrix
    ? scoreMinoritySentinel({
        seats: seatInputs,
        pairwiseCorrelationMatrix: telemetry.pairwiseCorrelationMatrix,
        disagreements: state.faultLineSynthesis?.faultLines.map((fl) => `${fl.topic}: ${fl.decisiveQuestion}`),
      })
    : undefined;

  await deps.updateTurn(comparison.id, turnId, (t) => ({
    ...t,
    crossLab5x5: { ...(t.crossLab5x5 ?? state), stage: "tallying" },
  }));

  const started = deps.now();
  let actionPlan = "";
  let usage: { durationMs?: number; inputTokens?: number; outputTokens?: number } = {};
  try {
    const res = await deps.generateText({
      workspacePath: ref.workspacePath,
      ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
      ...(comparison.origin ? { parentTaskId: comparison.origin.sessionId } : {}),
      selection: deps.selectionForModel(comparison, config.chairModel),
      messages: [{
        role: "user",
        content: buildCrossLabActionPlanPrompt(
          prompt,
          tallies,
          state.faultLineSynthesis?.consensusPoints ?? [],
          state.faultLineSynthesis?.faultLines ?? [],
        ),
      }],
      querySource: MODEL_COUNCIL_QUERY_SOURCE,
      maxOutputTokens: MODEL_COMPARISON_MAX_OUTPUT_TOKENS,
      requestTimeoutMs: MODEL_COMPARISON_REQUEST_TIMEOUT_MS,
      signal,
    });
    usage = reportedUsage(res, Math.max(0, deps.now() - started));
    actionPlan = (typeof res.text === "string" ? res.text : "").trim().slice(0, 12_000);
  } catch {
    actionPlan = "";
  }
  if (!actionPlan) {
    actionPlan = tallies.map((tally) =>
      `- ${tally.motionId} (${tally.title}): ${tally.outcome} (YES ${tally.yesCount} / AMEND ${tally.amendCount} / NO ${tally.noCount})`,
    ).join("\n") || "Review the motion tallies above for binding council decisions.";
  }

  const finalStage = signal.aborted ? "cancelled" : overallStatus;
  const ratification = {
    status: overallStatus,
    chairModel: config.chairModel,
    motionTallies: tallies,
    actionPlan,
    ...(telemetry ? { telemetry } : {}),
    ...(minoritySentinel ? { minoritySentinel } : {}),
    ...usage,
    createdAt: deps.now(),
  };

  const councilProjection: ComparisonCouncilVerdict = {
    status: signal.aborted ? "error" : "done",
    chairModel: config.chairModel,
    createdAt: ratification.createdAt,
    ...(signal.aborted ? { error: "Stopped" } : {}),
    consensus: (state.faultLineSynthesis?.consensusPoints ?? []).join("; ").slice(0, 4000) || undefined,
    disagreements: (state.faultLineSynthesis?.faultLines ?? []).map((fl) => `${fl.topic}: ${fl.decisiveQuestion}`).slice(0, 12),
    recommendation: actionPlan.slice(0, 4000),
    ...(telemetry ? { telemetry } : {}),
    ...(minoritySentinel ? { minoritySentinel } : {}),
    ...usage,
  };

  await deps.updateTurn(comparison.id, turnId, (t) => ({
    ...t,
    council: councilProjection,
    crossLab5x5: { ...(t.crossLab5x5 ?? state), stage: finalStage, ratification },
  }));
}
