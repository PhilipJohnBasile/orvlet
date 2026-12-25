// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Deterministic motion tallying, Chair action-plan prompt, and Markdown export for 5x5 Cross-Lab Council.
import type { CouncilSessionConfig } from "./model-council-config.js";
import type {
  CrossLabFaultLine,
  CrossLabMotion,
  CrossLabMotionOutcome,
  CrossLabMotionTally,
  CrossLabTurnState,
  CrossLabWave2Ballot,
} from "./model-council-cross-lab-schemas.js";

export * from "./model-council-cross-lab-schemas.js";
export * from "./model-council-cross-lab-prompts.js";

function dedupeStrings(items: readonly string[], limit: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

/** Deterministic TypeScript motion tallying (never delegated to LLM arithmetic). */
export function tallyCrossLabMotions(
  motions: readonly CrossLabMotion[],
  ballots: readonly CrossLabWave2Ballot[],
  quorum: number,
  votingSeatIds: readonly string[],
): { tallies: CrossLabMotionTally[]; overallStatus: "ratified" | "deadlocked" } {
  const votingSet = new Set(votingSeatIds);
  const validBallots = ballots.filter((ballot) => votingSet.has(ballot.seatId) && ballot.status === "done");
  const failedCount = Math.max(0, votingSeatIds.length - validBallots.length);

  const tallies = motions.map((motion): CrossLabMotionTally => {
    let yesCount = 0;
    let noCount = 0;
    let amendCount = 0;
    const amendments: string[] = [];
    const extraKillSwitches: string[] = [];
    const seatVotes: CrossLabMotionTally["seatVotes"] = [];

    for (const ballot of validBallots) {
      const entry = ballot.votes.find((vote) => vote.motionId === motion.id);
      if (!entry) continue;
      if (entry.vote === "YES") yesCount += 1;
      else if (entry.vote === "NO") noCount += 1;
      else if (entry.vote === "AMEND") {
        amendCount += 1;
        if (entry.amendmentText) amendments.push(`${ballot.seatId}: ${entry.amendmentText}`);
      }
      if (entry.killSwitchAddition) extraKillSwitches.push(entry.killSwitchAddition);
      seatVotes.push({
        seatId: ballot.seatId,
        vote: entry.vote,
        rationale: entry.rationale,
        ...(entry.amendmentText ? { amendmentText: entry.amendmentText } : {}),
      });
    }

    const cast = yesCount + noCount + amendCount;
    const support = yesCount + amendCount;
    const quorumMet = cast >= quorum;
    let outcome: CrossLabMotionOutcome;
    if (!quorumMet || cast === 0) {
      outcome = "deadlocked";
    } else if (motion.votingRule === "unanimous") {
      outcome = noCount === 0 && support === cast ? (amendCount > 0 ? "ratified_with_amendments" : "ratified") : "rejected";
    } else if (motion.votingRule === "supermajority") {
      const ratio = support / cast;
      if (ratio >= 2 / 3) outcome = amendCount > 0 ? "ratified_with_amendments" : "ratified";
      else if (noCount / cast > 0.5) outcome = "rejected";
      else outcome = "deadlocked";
    } else if (support > noCount) {
      outcome = amendCount > 0 ? "ratified_with_amendments" : "ratified";
    } else if (noCount > support) {
      outcome = "rejected";
    } else {
      outcome = "deadlocked";
    }

    return {
      motionId: motion.id,
      title: motion.title,
      proposal: motion.proposal,
      votingRule: motion.votingRule,
      yesCount,
      noCount,
      amendCount,
      failedCount,
      quorumMet,
      outcome,
      acceptedAmendments: outcome === "ratified_with_amendments" ? dedupeStrings(amendments, 5) : [],
      mergedAcceptanceGates: dedupeStrings(motion.acceptanceGates, 16),
      mergedKillSwitches: dedupeStrings([...motion.killSwitches, ...extraKillSwitches], 16),
      seatVotes,
    };
  });

  const anyRatified = tallies.some((t) => t.outcome === "ratified" || t.outcome === "ratified_with_amendments");
  const allQuorumMet = tallies.length > 0 && tallies.every((t) => t.quorumMet);
  return { tallies, overallStatus: allQuorumMet && anyRatified ? "ratified" : "deadlocked" };
}

export function buildCrossLabActionPlanPrompt(
  prompt: string,
  tallies: readonly CrossLabMotionTally[],
  consensusPoints: readonly string[],
  faultLines: readonly CrossLabFaultLine[],
): string {
  const tallyLines = tallies.map((tally) => [
    `- ${tally.motionId} (${tally.title}): ${tally.outcome.toUpperCase()} [YES ${tally.yesCount} / AMEND ${tally.amendCount} / NO ${tally.noCount}]`,
    `  Proposal: ${tally.proposal}`,
    tally.acceptedAmendments.length ? `  Accepted amendments: ${tally.acceptedAmendments.join(" | ")}` : "",
    tally.mergedAcceptanceGates.length ? `  Acceptance gates: ${tally.mergedAcceptanceGates.join(" | ")}` : "",
    tally.mergedKillSwitches.length ? `  Kill-switches: ${tally.mergedKillSwitches.join(" | ")}` : "",
  ].filter(Boolean).join("\n")).join("\n");
  return [
    "You are the Chair writing the concise final ratified action plan for this 5x5 Cross-Lab Council.",
    "STRICT RULE: The motion tallies below are final and binding. Never overturn, soften, or contradict a motion outcome.",
    "",
    `Brief: ${prompt.slice(0, 1200)}`,
    "",
    "Consensus points:",
    consensusPoints.map((point) => `- ${point}`).join("\n") || "- None.",
    "",
    "Resolved/open fault lines:",
    faultLines.map((line) => `- ${line.id} (${line.topic}): ${line.decisiveQuestion}`).join("\n") || "- None.",
    "",
    "Binding motion outcomes:",
    tallyLines,
    "",
    "Write a crisp, concrete Markdown action plan (under 500 words) stating: 1) Ratified execution order incorporating accepted amendments, 2) Mandatory acceptance gates, 3) Mandatory kill-switches, and 4) Any rejected or deadlocked items left out of scope.",
  ].join("\n");
}

export function renderCrossLabVerdictMarkdown(
  title: string,
  state: CrossLabTurnState,
  config: CouncilSessionConfig,
): string {
  const rat = state.ratification;
  if (!rat) return "";
  const header = rat.decisionId
    ? `## ${rat.decisionId} · ${title || "5×5 Cross-Lab Council"}`
    : `## 5×5 Cross-Lab Council · ${title || "Untitled council"}`;
  const motionRows = [
    "| Motion | Rule | YES / AMEND / NO | Outcome |",
    "| --- | --- | --- | --- |",
    ...rat.motionTallies.map((tally) =>
      `| ${tally.motionId}: ${tally.title.replaceAll("|", "\\|")} | ${tally.votingRule} | ${tally.yesCount} / ${tally.amendCount} / ${tally.noCount} | ${tally.outcome} |`,
    ),
  ].join("\n");
  const gates = dedupeStrings(rat.motionTallies.flatMap((t) => t.mergedAcceptanceGates), 16);
  const kills = dedupeStrings(rat.motionTallies.flatMap((t) => t.mergedKillSwitches), 16);
  const telemetryLine = rat.telemetry
    ? `Effective votes: ${rat.telemetry.effectiveVotes.toFixed(1)} / ${rat.telemetry.seatCount} (${rat.telemetry.familyDiversityCount} ${rat.telemetry.familyDiversityCount === 1 ? "family" : "families"})`
    : "";
  return [
    header,
    `Status: ${rat.status} · Chair: ${rat.chairModel} · Seats: ${config.seats.length}${telemetryLine ? ` · ${telemetryLine}` : ""}`,
    `### Ratified action plan\n\n${rat.actionPlan}`,
    `### Binding motion tallies\n\n${motionRows}`,
    gates.length ? `### Acceptance gates\n\n${gates.map((g) => `- ${g}`).join("\n")}` : "",
    kills.length ? `### Kill-switches\n\n${kills.map((k) => `- ${k}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}
