// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export type GateActor = "human" | "agent";
export type StepResultState = "none" | "pending-release" | "released" | "stale";

export interface GatedStep {
  id: string;
  dependsOn: readonly string[];
  /** The step's output needs human release before downstream steps may consume it. */
  humanGate: boolean;
  result: StepResultState;
  /** Downstream steps that already consumed this step's released result. */
  consumedBy: readonly string[];
}

export type GateOutcome =
  | { ok: true; steps: GatedStep[] }
  | { ok: false; error: "agent-cannot-release" | "unknown-step" | "not-pending-release" };

/** Only a human can release a gated output; the agent can neither approve nor bypass the gate. */
export function releaseStep(
  steps: readonly GatedStep[],
  id: string,
  actor: GateActor,
): GateOutcome {
  const step = steps.find((s) => s.id === id);
  if (!step) return { ok: false, error: "unknown-step" };
  if (actor !== "human") return { ok: false, error: "agent-cannot-release" };
  if (step.result !== "pending-release") return { ok: false, error: "not-pending-release" };
  return { ok: true, steps: steps.map((s) => (s.id === id ? { ...s, result: "released" } : s)) };
}

/** A step's output is published: gated steps wait for release, others release immediately. */
export function completeStep(steps: readonly GatedStep[], id: string): GatedStep[] {
  return steps.map((s) =>
    s.id === id ? { ...s, result: s.humanGate ? "pending-release" : "released" } : s,
  );
}

/** Downstream steps may start only when every dependency's result is released (not stale or pending). */
export function canStart(steps: readonly GatedStep[], id: string): boolean {
  const step = steps.find((s) => s.id === id);
  if (!step) return false;
  return step.dependsOn.every((dep) => steps.find((s) => s.id === dep)?.result === "released");
}

/**
 * Editing an upstream step marks it and every already-consumed downstream result stale (transitively).
 * Nothing reruns: the caller asks for an explicit retry of each stale step.
 */
export function markEdited(steps: readonly GatedStep[], id: string): GatedStep[] {
  const stale = new Set<string>();
  const visit = (stepId: string) => {
    if (stale.has(stepId)) return;
    stale.add(stepId);
    const step = steps.find((s) => s.id === stepId);
    for (const consumer of step?.consumedBy ?? []) visit(consumer);
  };
  visit(id);
  return steps.map((s) => (stale.has(s.id) && s.result !== "none" ? { ...s, result: "stale" } : s));
}

export function staleStepsNeedingRetry(steps: readonly GatedStep[]): string[] {
  return steps.filter((s) => s.result === "stale").map((s) => s.id);
}

/** Explicit retry clears the stale result so the step can run again. */
export function retryStep(steps: readonly GatedStep[], id: string): GatedStep[] {
  return steps.map((s) => (s.id === id && s.result === "stale" ? { ...s, result: "none" } : s));
}
