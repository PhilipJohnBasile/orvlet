// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { z } from "zod";

const toolObservation = z.object({
  role: z.literal("tool"),
  name: z.string().min(1).max(128),
  callFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  visibility: z.enum(["agent", "private"]),
  outcome: z.enum(["ok", "failed", "refused", "duplicate"]),
  exitCode: z.number().int().optional(),
  appliedEdit: z.boolean().optional(),
  stdout: z.string().optional(),
});

export const benchEpisodeSchema = z.array(z.object({
  turn: z.number().int().nonnegative(),
  tools: z.array(toolObservation),
})).min(1).superRefine((episode, context) => {
  for (let i = 1; i < episode.length; i++) {
    if (episode[i]!.turn <= episode[i - 1]!.turn) {
      context.addIssue({ code: "custom", path: [i, "turn"], message: "Episode turns must be strictly increasing." });
    }
  }
});

type BenchEpisode = z.infer<typeof benchEpisodeSchema>;

/** The model receives only stdout explicitly recorded as visible during its own episode. */
export function agentVisiblePytestStdout(episode: BenchEpisode): string[] {
  return episode.flatMap(({ tools }) => tools
    .filter((tool) => tool.visibility === "agent" && tool.name === "run_pytest" && tool.stdout !== undefined)
    .map((tool) => tool.stdout!));
}

export function auditBenchEpisode(episode: BenchEpisode) {
  let explorationTurns = 0;
  let refusalTurns = 0;
  let duplicateTurns = 0;
  let sawEdit = false;
  let passedAfterLastEdit = false;
  let failedPytestCalls = 0;
  let duplicateRun = 0;
  let longestDuplicateRun = 0;
  let lastFingerprint: string | undefined;
  for (const { tools } of episode) {
    const visible = tools.filter((tool) => tool.visibility === "agent");
    if (visible.length && !visible.some((tool) => tool.appliedEdit)) explorationTurns++;
    if (visible.some((tool) => tool.outcome === "refused")) refusalTurns++;
    if (visible.some((tool) => tool.outcome === "duplicate")) duplicateTurns++;

    const fingerprints = new Set<string>();
    for (const tool of visible) {
      if (tool.appliedEdit) {
        sawEdit = true;
        passedAfterLastEdit = false;
        fingerprints.clear();
        lastFingerprint = undefined;
        duplicateRun = 0;
      } else if (sawEdit) {
        fingerprints.add(tool.callFingerprint);
        const passed = tool.outcome === "ok" && tool.exitCode === 0;
        if (tool.name === "run_pytest" && !passed) failedPytestCalls++;
        if ((tool.name === "run_pytest" || tool.name === "run_python") && passed) passedAfterLastEdit = true;
      }
    }
    const fingerprint = fingerprints.size === 1 ? fingerprints.values().next().value : undefined;
    duplicateRun = fingerprint === undefined ? 0 : fingerprint === lastFingerprint ? duplicateRun + 1 : 1;
    longestDuplicateRun = Math.max(longestDuplicateRun, duplicateRun);
    lastFingerprint = fingerprint;
  }

  const reasons = [];
  if (sawEdit && !passedAfterLastEdit) reasons.push("Missing visible passing check after the final edit.");
  if (failedPytestCalls >= 15) reasons.push("Post-edit failed pytest limit reached.");
  if (longestDuplicateRun >= 3) reasons.push("Consecutive post-edit duplicate-call turn limit reached.");
  return { passed: reasons.length === 0, reasons, explorationTurns, refusalTurns, duplicateTurns, failedPytestCalls, longestDuplicateRun,
    visiblePytestOutputs: agentVisiblePytestStdout(episode).length };
}
