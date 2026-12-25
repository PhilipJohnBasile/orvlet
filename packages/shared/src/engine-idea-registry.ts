/**
 * Engine idea registry (specs/engine-idea-registry.md, row 2662). Each optimization idea is recorded
 * with its prediction made before measuring, its evidence class and three separate status axes, so a
 * dead idea is not tried again without new evidence. The registry shape and the transition rules are
 * ported in spirit from an earlier engine project's idea list (MIT, Philip John Basile). Pure.
 */
import { z } from "zod";

export const EVIDENCE_CLASSES = ["measured-same-commit", "measured-cross-session", "synthetic-fixture", "offline-simulation", "calibrated-model", "literature-only"] as const;
export const MECHANISM_STATUSES = ["real", "unproven", "falsified"] as const;
export const PERFORMANCE_STATUSES = ["win", "neutral", "loss", "unmeasured"] as const;
export const SHIPPING_STATUSES = ["default-on", "opt-in", "retained", "dead", "not-built"] as const;

export const engineIdeaSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
    title: z.string().min(1).max(200),
    /** Written before the measurement. */
    prediction: z.string().min(1).max(600),
    evidenceClass: z.enum(EVIDENCE_CLASSES),
    evidence: z.array(z.string().min(1).max(400)).max(10),
    mechanism: z.enum(MECHANISM_STATUSES),
    performance: z.enum(PERFORMANCE_STATUSES),
    shipping: z.enum(SHIPPING_STATUSES),
    source: z.string().min(1).max(200),
  })
  .strict();
export type EngineIdea = z.infer<typeof engineIdeaSchema>;

export const engineIdeaRegistrySchema = z.object({ schemaVersion: z.literal(1), ideas: z.array(engineIdeaSchema) }).strict();
export type EngineIdeaRegistry = z.infer<typeof engineIdeaRegistrySchema>;

export class EngineIdeaRegistryError extends Error {}

/** Problems that make a registry invalid; empty when it is consistent. */
export function engineIdeaRegistryProblems(registry: EngineIdeaRegistry): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const idea of registry.ideas) {
    if (seen.has(idea.id)) problems.push(`Duplicate idea id ${idea.id}.`);
    seen.add(idea.id);
    if (idea.shipping === "dead" && idea.performance === "unmeasured") problems.push(`${idea.id}: a dead idea needs a measured performance verdict.`);
    if (idea.shipping === "dead" && idea.evidence.length === 0) problems.push(`${idea.id}: a dead idea needs at least one evidence line.`);
    if (idea.shipping === "default-on" && idea.performance === "loss") problems.push(`${idea.id}: a losing idea cannot be default-on.`);
    if (idea.mechanism === "falsified" && idea.shipping !== "dead" && idea.shipping !== "not-built") problems.push(`${idea.id}: a falsified mechanism can only be dead or not-built.`);
  }
  return problems;
}

/**
 * Moves an idea to a new state. A dead idea can only leave `dead` when the update cites new evidence
 * (at least one line not already recorded) and a new evidence class at least as strong as before.
 */
export function updateEngineIdea(
  registry: EngineIdeaRegistry,
  id: string,
  change: Partial<Pick<EngineIdea, "mechanism" | "performance" | "shipping" | "evidenceClass">> & { newEvidence?: string[] },
): EngineIdeaRegistry {
  const existing = registry.ideas.find((idea) => idea.id === id);
  if (!existing) throw new EngineIdeaRegistryError(`Unknown idea ${id}.`);
  const added = (change.newEvidence ?? []).filter((line) => !existing.evidence.includes(line));
  if (existing.shipping === "dead" && change.shipping !== undefined && change.shipping !== "dead") {
    if (added.length === 0) throw new EngineIdeaRegistryError(`${id} is dead; reopening it needs new evidence.`);
    const rank = (value: string) => EVIDENCE_CLASSES.indexOf(value as (typeof EVIDENCE_CLASSES)[number]);
    if (change.evidenceClass === undefined || rank(change.evidenceClass) > rank(existing.evidenceClass)) {
      throw new EngineIdeaRegistryError(`${id} is dead; reopening it needs evidence of an equal or stronger class than ${existing.evidenceClass}.`);
    }
  }
  const next: EngineIdea = { ...existing, ...change, evidence: [...existing.evidence, ...added] };
  delete (next as { newEvidence?: unknown }).newEvidence;
  const ideas = registry.ideas.map((idea) => (idea.id === id ? engineIdeaSchema.parse(next) : idea));
  const result = { ...registry, ideas };
  const problems = engineIdeaRegistryProblems(result);
  if (problems.length > 0) throw new EngineIdeaRegistryError(problems.join(" "));
  return result;
}

export function renderEngineIdeaRegistry(registry: EngineIdeaRegistry): string {
  const lines = ["| Idea | Prediction | Evidence class | Mechanism | Performance | Shipping |", "| --- | --- | --- | --- | --- | --- |"];
  for (const idea of registry.ideas) {
    lines.push(`| ${idea.title} (${idea.id}) | ${idea.prediction} | ${idea.evidenceClass} | ${idea.mechanism} | ${idea.performance} | ${idea.shipping} |`);
  }
  return lines.join("\n");
}
