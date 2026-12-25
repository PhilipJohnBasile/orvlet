/**
 * Bounded evolution loop on top of the Harness² gates (row 1596,
 * specs/predictive-router-and-harness-rows1594-1596.md): seeded mutation from trace-cited hunks,
 * a Practice-only validation split, multi-round evolution through an injected evaluator port,
 * and apply/rollback execution through an injected store port. Pure and deterministic: no
 * unseeded randomness, clock, file writes or self-promotion — the existing promotion gate in
 * harness-optimizer.ts remains the only path to `promote`.
 */
import {
  harnessPromotionGate,
  harnessTaskSetProblem,
  parentPopulationCache,
  type HarnessCandidate,
  type HarnessCandidateHunk,
  type HarnessEvaluation,
  type HarnessPromotionVerdict,
  type HarnessScoredCandidate,
  type HarnessTaskSet,
} from "./harness-optimizer.js";

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function textLineCount(text: string): number {
  if (text === "") return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

export const HARNESS_EVOLUTION_MAX_ROUNDS = 8;
export const HARNESS_EVOLUTION_MAX_POPULATION = 32;

/** FNV-1a over UTF-16 code units; evidence hash for rollback receipts and seed hashing. */
export function harnessTextHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function seedToUint32(seed: string | number): number {
  if (typeof seed === "number" && Number.isFinite(seed)) return Math.floor(seed) >>> 0;
  return Number.parseInt(harnessTextHash(String(seed)), 16) >>> 0;
}

/** Seeded PRNG (mulberry32). The only randomness source in the evolution loop. */
export function harnessSeededRng(seed: string | number): () => number {
  let state = seedToUint32(seed) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** A candidate the loop can mutate: artifact text plus optional numeric parameters. */
export interface HarnessEvolvableCandidate extends HarnessCandidate {
  text: string;
  params?: Record<string, number>;
  parentId?: string;
}

export interface HarnessMutationRecord {
  parentId: string;
  seed: string;
  appliedHunkIds: string[];
  paramDeltas: Record<string, number>;
}

export interface HarnessMutant {
  candidate: HarnessEvolvableCandidate;
  mutation: HarnessMutationRecord;
}

function appendedTextDiff(parentText: string, addedLines: string[]): string {
  if (addedLines.length === 0) return "";
  const baseLines = textLineCount(parentText);
  return `--- a/current\n+++ b/candidate\n@@ -${baseLines},0 +${baseLines + 1},${addedLines.length} @@\n${addedLines.map((line) => `+${line}`).join("\n")}\n`;
}

function paramsDiff(
  before: Record<string, number> | undefined,
  after: Record<string, number>,
  deltas: Record<string, number>,
): string {
  const changed = Object.keys(deltas)
    .filter((key) => deltas[key] !== 0)
    .sort(compareText);
  if (changed.length === 0) return "";
  const lines = changed.flatMap((key) => [`-${key}=${before?.[key] ?? 0}`, `+${key}=${after[key]}`]);
  return `--- a/params\n+++ b/params\n${lines.join("\n")}\n`;
}

/**
 * Candidate mutation: small deterministic variations of one parent. Each mutant applies a
 * seeded subset of the trace-cited hunks (lines already present are skipped) and nudges each
 * numeric parameter by a seeded delta. Same parent, hunks, seed and count always produce the
 * identical mutants; there is no unseeded randomness.
 */
export function mutateHarnessCandidate(input: {
  parent: HarnessEvolvableCandidate;
  hunks: readonly HarnessCandidateHunk[];
  seed: string | number;
  count: number;
}): HarnessMutant[] {
  const count = Math.max(0, Math.min(HARNESS_EVOLUTION_MAX_POPULATION, Math.floor(input.count) || 0));
  const orderedHunks = [...input.hunks].sort((left, right) => compareText(left.id, right.id));
  const presentLines = new Set(input.parent.text.split("\n").map((line) => line.trim()));
  const paramKeys = Object.keys(input.parent.params ?? {}).sort(compareText);
  const mutants: HarnessMutant[] = [];
  for (let index = 0; index < count; index += 1) {
    const seed = `${input.seed}:${input.parent.id}:${index}`;
    const rng = harnessSeededRng(seed);
    const appliedHunks = orderedHunks.filter(() => rng() < 0.5);
    const addedLines = appliedHunks
      .flatMap((hunk) => hunk.addedLines)
      .filter((line) => !presentLines.has(line.trim()));
    const text =
      addedLines.length === 0
        ? input.parent.text
        : `${input.parent.text === "" || input.parent.text.endsWith("\n") ? input.parent.text : `${input.parent.text}\n`}${addedLines.join("\n")}\n`;
    const params: Record<string, number> = { ...input.parent.params };
    const paramDeltas: Record<string, number> = {};
    for (const key of paramKeys) {
      const before = input.parent.params![key]!;
      const step = Math.max(1, Math.abs(before) * 0.1);
      const delta = Math.round((rng() - 0.5) * 2 * step * 100) / 100;
      paramDeltas[key] = delta;
      params[key] = Math.round((before + delta) * 100) / 100;
    }
    const diff = `${appendedTextDiff(input.parent.text, addedLines)}${paramsDiff(input.parent.params, params, paramDeltas)}`;
    mutants.push({
      candidate: {
        id: `${input.parent.id}-m${index}`,
        version: `${input.parent.version}+m${index}`,
        text,
        ...(paramKeys.length > 0 ? { params } : {}),
        parentId: input.parent.id,
        ...(diff ? { diff } : {}),
      },
      mutation: {
        parentId: input.parent.id,
        seed,
        appliedHunkIds: appliedHunks.map((hunk) => hunk.id),
        paramDeltas,
      },
    });
  }
  return mutants;
}

export interface HarnessPracticeValidationSplit {
  /** Generation-visible Practice tasks (mutation and Practice scoring only ever see these). */
  train: string[];
  /** Held back from generation; used only to report on the final best candidate. */
  validation: string[];
}

/**
 * Validation split: carves a seeded validation subset out of Practice only. Train and
 * validation partition Practice and are disjoint; Exam is validated for disjointness and is
 * never an input to the split itself. Same sets and seed give the identical split.
 */
export function splitHarnessPracticeValidation(input: {
  sets: HarnessTaskSet;
  seed: string | number;
  /** Exact validation size; defaults to one third of Practice (at least one when Practice > 1). */
  validationCount?: number;
}): HarnessPracticeValidationSplit {
  const problem = harnessTaskSetProblem(input.sets);
  if (problem) throw new Error(`Harness task set is unusable: ${problem}.`);
  const practice = [...input.sets.practice];
  const requested =
    input.validationCount ??
    (practice.length > 1 ? Math.max(1, Math.floor(practice.length / 3)) : 0);
  const count = Math.max(0, Math.min(practice.length - 1, Math.floor(requested) || 0));
  const rng = harnessSeededRng(`${input.seed}:validation`);
  const shuffled = [...practice];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    [shuffled[index], shuffled[swap]] = [shuffled[swap]!, shuffled[index]!];
  }
  const validation = shuffled.slice(0, count).sort(compareText);
  const validationSet = new Set(validation);
  return { train: practice.filter((task) => !validationSet.has(task)), validation };
}

/** The loop evaluator port. Its split can only be Practice or validation — never Exam. */
export type HarnessLoopEvaluator = (
  candidate: HarnessEvolvableCandidate,
  tasks: readonly string[],
  split: "practice" | "validation",
) => Promise<HarnessEvaluation>;

export interface HarnessLineageEntry {
  candidateId: string;
  parentId: string | null;
  round: number;
  seed: string | null;
  appliedHunkIds: string[];
  paramDeltas: Record<string, number>;
  practiceSuccess?: number;
}

export interface HarnessEvolutionRoundRecord {
  round: number;
  populationIds: string[];
  parentIds: string[];
}

export interface HarnessEvolutionResult {
  best: (HarnessScoredCandidate & { candidate: HarnessEvolvableCandidate }) | null;
  lineage: HarnessLineageEntry[];
  rounds: HarnessEvolutionRoundRecord[];
  validation: {
    tasks: string[];
    best?: HarnessEvaluation;
    incumbent?: HarnessEvaluation;
  };
  /** Present only when the caller supplied an Exam evaluator; the loop never sets `reviewed`. */
  promotion?: HarnessPromotionVerdict;
  promoted: boolean;
  stoppedReason: "max-rounds" | "no-new-candidates" | "no-candidates";
}

function candidateSignature(candidate: HarnessEvolvableCandidate): string {
  const params = Object.keys(candidate.params ?? {})
    .sort(compareText)
    .map((key) => `${key}=${candidate.params![key]}`)
    .join(",");
  return `${harnessTextHash(candidate.text)}|${params}`;
}

/**
 * The bounded evolution loop. Each round mutates the Parent Population Cache (only parents
 * breed), evaluates the new population on generation-visible Practice (train) only, and keeps
 * the best K as the next parents. Bounded rounds and population guarantee termination; the
 * loop also stops when a round produces no new candidate. After evolution, the best candidate
 * and the incumbent are reported on validation, and the existing promotion gate runs only when
 * the caller supplied a separate Exam evaluator — the loop never promotes by itself.
 */
export async function runHarnessEvolutionLoop(input: {
  sets: HarnessTaskSet;
  incumbent: HarnessEvolvableCandidate;
  hunks: readonly HarnessCandidateHunk[];
  seed: string | number;
  evaluate: HarnessLoopEvaluator;
  maxRounds?: number;
  populationPerParent?: number;
  parentCapacity?: number;
  validationCount?: number;
  /** Separate Exam port, invoked only after evolution completes, for the promotion gate. */
  evaluateOnExam?: (
    candidate: HarnessEvolvableCandidate,
    examTasks: readonly string[],
  ) => Promise<HarnessEvaluation>;
  maxRegression?: number;
  maxMeanLatencyMs?: number;
  maxMeanCostUsd?: number;
  /** Explicit review approval; the loop never sets this itself. Default: false. */
  reviewed?: boolean;
}): Promise<HarnessEvolutionResult> {
  const problem = harnessTaskSetProblem(input.sets);
  if (problem) throw new Error(`Harness task set is unusable: ${problem}.`);
  const maxRounds = Math.max(
    1,
    Math.min(HARNESS_EVOLUTION_MAX_ROUNDS, Math.floor(input.maxRounds ?? 3) || 1),
  );
  const perParent = Math.max(
    1,
    Math.min(HARNESS_EVOLUTION_MAX_POPULATION, Math.floor(input.populationPerParent ?? 3) || 1),
  );
  const split = splitHarnessPracticeValidation({
    sets: input.sets,
    seed: input.seed,
    validationCount: input.validationCount,
  });
  const lineage: HarnessLineageEntry[] = [
    {
      candidateId: input.incumbent.id,
      parentId: null,
      round: 0,
      seed: null,
      appliedHunkIds: [],
      paramDeltas: {},
    },
  ];
  const lineageById = new Map(lineage.map((entry) => [entry.candidateId, entry]));
  const seenSignatures = new Set([candidateSignature(input.incumbent)]);
  const rounds: HarnessEvolutionRoundRecord[] = [];
  let parents: Array<HarnessScoredCandidate & { candidate: HarnessEvolvableCandidate }> = [];
  let breeders: HarnessEvolvableCandidate[] = [input.incumbent];
  let stoppedReason: HarnessEvolutionResult["stoppedReason"] = "max-rounds";

  for (let round = 1; round <= maxRounds; round += 1) {
    const population: HarnessEvolvableCandidate[] = [];
    for (const breeder of breeders) {
      if (population.length >= HARNESS_EVOLUTION_MAX_POPULATION) break;
      const mutants = mutateHarnessCandidate({
        parent: breeder,
        hunks: input.hunks,
        seed: `${input.seed}:round:${round}`,
        count: perParent,
      });
      for (const mutant of mutants) {
        const signature = candidateSignature(mutant.candidate);
        if (seenSignatures.has(signature)) continue;
        seenSignatures.add(signature);
        population.push(mutant.candidate);
        const entry: HarnessLineageEntry = {
          candidateId: mutant.candidate.id,
          parentId: mutant.mutation.parentId,
          round,
          seed: mutant.mutation.seed,
          appliedHunkIds: mutant.mutation.appliedHunkIds,
          paramDeltas: mutant.mutation.paramDeltas,
        };
        lineage.push(entry);
        lineageById.set(entry.candidateId, entry);
      }
    }
    const bounded = population.slice(0, HARNESS_EVOLUTION_MAX_POPULATION);
    if (bounded.length === 0) {
      stoppedReason = parents.length === 0 && round === 1 ? "no-candidates" : "no-new-candidates";
      break;
    }
    const scored: Array<HarnessScoredCandidate & { candidate: HarnessEvolvableCandidate }> = [];
    for (const candidate of bounded) {
      const practice = await input.evaluate(candidate, split.train, "practice");
      scored.push({ candidate, practice });
      const entry = lineageById.get(candidate.id);
      if (entry) entry.practiceSuccess = practice.success;
    }
    parents = parentPopulationCache(scored, input.parentCapacity) as typeof parents;
    rounds.push({
      round,
      populationIds: bounded.map((candidate) => candidate.id),
      parentIds: parents.map((entry) => entry.candidate.id),
    });
    breeders = parents.map((entry) => entry.candidate);
    if (round === maxRounds) stoppedReason = "max-rounds";
  }

  const best = parents[0] ?? null;
  const validation: HarnessEvolutionResult["validation"] = { tasks: split.validation };
  if (best && split.validation.length > 0) {
    validation.best = await input.evaluate(best.candidate, split.validation, "validation");
    validation.incumbent = await input.evaluate(input.incumbent, split.validation, "validation");
  }
  let promotion: HarnessPromotionVerdict | undefined;
  if (best && input.evaluateOnExam) {
    const candidateExam = await input.evaluateOnExam(best.candidate, input.sets.exam);
    const incumbentExam = await input.evaluateOnExam(input.incumbent, input.sets.exam);
    promotion = harnessPromotionGate({
      candidate: best.candidate,
      sets: input.sets,
      candidateExam,
      incumbentExam,
      maxRegression: input.maxRegression,
      maxMeanLatencyMs: input.maxMeanLatencyMs,
      maxMeanCostUsd: input.maxMeanCostUsd,
      reviewed: input.reviewed ?? false,
    });
  }
  return {
    best,
    lineage,
    rounds,
    validation,
    ...(promotion ? { promotion } : {}),
    promoted: promotion?.decision === "promote",
    stoppedReason,
  };
}

/** Injected artifact store port for apply/rollback. Implementations own any real persistence. */
export interface HarnessArtifactStore {
  read(): Promise<string> | string;
  write(text: string): Promise<void> | void;
}

export interface HarnessApplyReceipt {
  candidateId: string;
  priorText: string;
  appliedText: string;
  priorHash: string;
  appliedHash: string;
}

/**
 * Applies a promoted candidate through the store port, recording the prior text for rollback.
 * Refuses (writes nothing) unless the existing gate returned `promote`.
 */
export async function applyPromotedHarnessCandidate(input: {
  store: HarnessArtifactStore;
  candidate: HarnessEvolvableCandidate;
  verdict: HarnessPromotionVerdict;
}): Promise<HarnessApplyReceipt> {
  if (input.verdict.decision !== "promote") {
    throw new Error(
      `Refusing to apply candidate ${input.candidate.id}: promotion gate returned ${input.verdict.decision} (${input.verdict.reasons.join("; ")}).`,
    );
  }
  const priorText = await input.store.read();
  await input.store.write(input.candidate.text);
  const appliedText = await input.store.read();
  if (appliedText !== input.candidate.text) {
    throw new Error(`Applying candidate ${input.candidate.id} did not read back identically.`);
  }
  return {
    candidateId: input.candidate.id,
    priorText,
    appliedText,
    priorHash: harnessTextHash(priorText),
    appliedHash: harnessTextHash(appliedText),
  };
}

/** Restores the prior text recorded at apply time and verifies byte-identity on read-back. */
export async function rollbackHarnessCandidate(input: {
  store: HarnessArtifactStore;
  receipt: HarnessApplyReceipt;
}): Promise<void> {
  await input.store.write(input.receipt.priorText);
  const restored = await input.store.read();
  if (restored !== input.receipt.priorText || harnessTextHash(restored) !== input.receipt.priorHash) {
    throw new Error(
      `Rollback of candidate ${input.receipt.candidateId} did not restore the prior text byte-identically.`,
    );
  }
}
