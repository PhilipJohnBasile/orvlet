// Harness evolution as a product surface (row 1596,
// specs/predictive-router-and-harness-rows1594-1596.md, "Product surface"): the versioned task
// suites, the live local-model run, the separate diff-review step, promotion through the
// file-backed artifact store with an active-harness pointer that agent runtimes read, and rollback.
// Used by `orvlet harness` and by the row 1596 developer scripts. Node only. The live run talks
// only to the Ollama-compatible endpoint the caller names and refuses to run when it does not
// answer; there is no synthetic fallback. Nothing here decides a review on its own.
import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  applyPromotedHarnessCandidate,
  rollbackHarnessCandidate,
  type HarnessApplyReceipt,
} from "./harness-evolution.js";
import {
  runHarnessEvolutionConsumer,
  type HarnessConsumerRun,
  type HarnessTaskGenerator,
} from "./harness-evolution-consumer.js";
import { buildHarnessEvolutionReceiptBody, type HarnessEvolutionReceipt } from "./harness-evolution-receipt.js";
import {
  clearActiveHarnessPointer,
  fileHarnessArtifactStore,
  loadHarnessEvolutionReceipt,
  saveHarnessEvolutionReceipt,
  writeActiveHarnessPointer,
} from "./harness-evolution-store-node.js";
import {
  harnessCumulativeReviewDiff,
  harnessReviewDecisionSchema,
  harnessReviewVerdict,
  type HarnessReviewDecision,
} from "./harness-review.js";
import type { HarnessPromotionVerdict } from "./harness-optimizer.js";
import { HARNESS_EVOLUTION_SUITES, harnessSuiteSets } from "./harness-evolution-suites.js";
import { canonicalJson } from "./qualification-receipt.js";

export function harnessSha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The incumbent harness text every run starts from. */
export const HARNESS_INCUMBENT_TEXT = "# Harness\n\nAnswer the user's request.\n";

export { HARNESS_EVOLUTION_SUITES, harnessSuiteSets } from "./harness-evolution-suites.js";

export class HarnessEvolutionRefusal extends Error {}

async function probeModel(endpoint: string, model: string | undefined): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${endpoint}/api/tags`, { signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    throw new HarnessEvolutionRefusal(
      `No local model endpoint answered at ${endpoint} (${String(error)}). Refusing to run: harness evolution never substitutes synthetic outcomes.`,
    );
  }
  if (!response.ok) throw new HarnessEvolutionRefusal(`Endpoint ${endpoint} returned ${response.status} for /api/tags. Refusing to run.`);
  const body = (await response.json()) as { models?: Array<{ name?: string; size?: number }> };
  const models = (body.models ?? []).filter((entry) => typeof entry.name === "string");
  if (model) {
    if (!models.some((entry) => entry.name === model)) {
      throw new HarnessEvolutionRefusal(
        `Model ${model} is not served by ${endpoint} (served: ${models.map((entry) => entry.name).join(", ") || "none"}).`,
      );
    }
    return model;
  }
  const smallest = [...models].sort((left, right) => (left.size ?? 0) - (right.size ?? 0))[0];
  if (!smallest?.name) throw new HarnessEvolutionRefusal(`Endpoint ${endpoint} serves no models. Refusing to run.`);
  return smallest.name;
}

/** Thinking-capable models run with thinking off so the 96-token cap bounds the answer itself. */
async function thinkingCapable(endpoint: string, modelId: string): Promise<boolean> {
  const response = await fetch(`${endpoint}/api/show`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: modelId }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) return false;
  const body = (await response.json()) as { capabilities?: string[] };
  return (body.capabilities ?? []).includes("thinking");
}

function liveGenerator(endpoint: string, modelId: string, thinkOff: boolean, delivery: "system" | "prompt-prefix"): HarnessTaskGenerator {
  return async ({ candidate, taskCase }) => {
    // Params are scaled x100 so seeded param nudges stay small for a 0-2 temperature.
    const temperature = Math.min(2, Math.max(0, (candidate.params?.temperatureTimes100 ?? 70) / 100));
    const started = performance.now();
    const response = await fetch(`${endpoint}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: modelId,
        // A local model whose template is a bare prompt (for example a GGUF imported with
        // TEMPLATE {{ .Prompt }}) silently drops a system prompt, which would make every text
        // mutation invisible to the model. prompt-prefix sends the harness text ahead of the task.
        ...(delivery === "system"
          ? { system: candidate.text, prompt: taskCase.prompt }
          : { prompt: `${candidate.text}\n\n${taskCase.prompt}` }),
        stream: false,
        ...(thinkOff ? { think: false } : {}),
        options: { temperature, num_predict: 96, seed: 1596 },
      }),
      signal: AbortSignal.timeout(180_000),
    });
    const latencyMs = Math.round((performance.now() - started) * 1000) / 1000;
    if (!response.ok) throw new Error(`Generation for ${taskCase.id} returned ${response.status}.`);
    const body = (await response.json()) as { response?: unknown };
    const text = typeof body.response === "string" ? body.response : "";
    return { text, latencyMs, outputHash: `sha256:${harnessSha256Hex(text)}` };
  };
}

export interface LiveHarnessEvolutionResult {
  runId: string;
  modelId: string;
  receipt: HarnessEvolutionReceipt;
  receiptPath: string;
  run: HarnessConsumerRun;
}

/** One live multi-round evolution run against a local model; saves its receipt in `runtimeDir`. */
export async function runLiveHarnessEvolution(input: {
  endpoint: string;
  model?: string;
  seed: string;
  rounds: number;
  suite: string;
  delivery: "system" | "prompt-prefix";
  runtimeDir: string;
  runId?: string;
  reviewed?: boolean;
}): Promise<LiveHarnessEvolutionResult> {
  const suite = HARNESS_EVOLUTION_SUITES[input.suite];
  if (!suite) throw new HarnessEvolutionRefusal(`The suite must be one of ${Object.keys(HARNESS_EVOLUTION_SUITES).join(", ")}.`);
  const endpoint = input.endpoint.replace(/\/+$/u, "");
  const sets = harnessSuiteSets(suite);
  const modelId = await probeModel(endpoint, input.model);
  const runDate = new Date().toISOString().slice(0, 10);
  const runId =
    input.runId ??
    `${runDate}-${modelId.replace(/[^A-Za-z0-9._-]+/gu, "-")}-seed${input.seed}${input.suite === "v1" ? "" : `-suite${input.suite}`}`;
  const incumbent = { id: "incumbent-v1", version: "v1", text: HARNESS_INCUMBENT_TEXT, params: { temperatureTimes100: 70 } };
  const run = await runHarnessEvolutionConsumer({
    sets,
    cases: suite,
    incumbent,
    generate: liveGenerator(endpoint, modelId, await thinkingCapable(endpoint, modelId), input.delivery),
    seed: Number(input.seed) || input.seed,
    maxRounds: input.rounds || 3,
    populationPerParent: 2,
    parentCapacity: 2,
    withExamGate: true,
    reviewed: input.reviewed ?? false,
  });
  const body = buildHarnessEvolutionReceiptBody({
    runId,
    outcomeSource: "live-local-model",
    endpoint,
    modelId,
    harnessDelivery: input.delivery,
    seed: input.seed,
    sets,
    run,
    incumbent,
  });
  const saved = await saveHarnessEvolutionReceipt({ dir: input.runtimeDir, body });
  return { runId, modelId, receipt: saved.receipt, receiptPath: saved.path, run };
}

export interface HarnessReviewView {
  receipt: HarnessEvolutionReceipt;
  diff: string | undefined;
  diffSha256: string | undefined;
  lines: string[];
}

/** The separate review step: what the reviewer sees. Writes nothing. */
export async function showHarnessReview(receiptPath: string): Promise<HarnessReviewView> {
  const receipt = await loadHarnessEvolutionReceipt(receiptPath);
  const diff = harnessCumulativeReviewDiff(receipt);
  const lines = [
    `run ${receipt.runId} (${receipt.outcomeSource}, model ${receipt.modelId}, receipt ${receipt.contentHash})`,
    `winner: ${receipt.winnerId ?? "none"}; validation rejected: ${receipt.validationRejected}`,
  ];
  if (receipt.validation.best && receipt.validation.incumbent)
    lines.push(`validation success: winner ${receipt.validation.best.success} vs incumbent ${receipt.validation.incumbent.success}`);
  if (receipt.exam)
    lines.push(
      `exam success: winner ${receipt.exam.winner.success} vs incumbent ${receipt.exam.incumbent.success} over ${receipt.exam.winner.evaluatedTasks} held-out tasks`,
    );
  for (const review of receipt.diffReviews) {
    lines.push(
      `  round ${review.round} ${review.candidateId} <- ${review.parentId ?? "-"} [${review.disposition}] practice=${review.practiceSuccess ?? "n/a"} hunks=${review.appliedHunks.map((hunk) => `${hunk.failureKind}(${hunk.traceIds.length} traces)`).join(",") || "none"}`,
    );
  }
  if (diff === undefined) {
    lines.push("No reviewable winner diff was recorded (no winner, or a run from before artifacts were recorded).");
  } else {
    lines.push("", "=== cumulative diff: incumbent -> winner ===", diff || "(no changes)", `=== diff sha256: ${harnessSha256Hex(diff)} ===`);
  }
  return { receipt, diff, diffSha256: diff === undefined ? undefined : harnessSha256Hex(diff), lines };
}

export interface HarnessDecisionResult {
  runId: string;
  decision: "approve" | "reject";
  reviewer: string;
  decisionPath: string;
  decisionContentHash: string;
  verdict: HarnessPromotionVerdict;
  applied?: {
    artifactPath: string;
    applyReceiptPath: string;
    activePointerPath: string;
    appliedSha256: string;
    priorSha256: string;
  };
}

/**
 * Records the reviewer's decision (bound to the run, its winner and the exact diff), runs the
 * existing promotion gate with `reviewed` from that decision, and only on `promote` writes the
 * candidate through the file-backed store, records an apply receipt and points the active harness
 * at it. A decision for another run, candidate or diff is refused by the gate, never promoted.
 */
export async function decideHarnessReview(input: {
  receiptPath: string;
  decision: "approve" | "reject";
  diffSha256: string;
  reviewer: string;
  note?: string;
  runtimeDir: string;
  artifactPath?: string;
  now?: Date;
}): Promise<HarnessDecisionResult> {
  const receipt = await loadHarnessEvolutionReceipt(input.receiptPath);
  const body: Omit<HarnessReviewDecision, "contentHash"> = {
    schemaVersion: 1,
    kind: "harness-review-decision",
    runId: receipt.runId,
    runContentHash: receipt.contentHash as HarnessReviewDecision["runContentHash"],
    candidateId: receipt.winnerArtifact?.candidateId ?? receipt.winnerId ?? "none",
    diffSha256: input.diffSha256,
    decision: input.decision,
    reviewer: input.reviewer,
    ...(input.note ? { note: input.note } : {}),
    decidedAt: (input.now ?? new Date()).toISOString(),
  };
  const decision = harnessReviewDecisionSchema.parse({ ...body, contentHash: `sha256:${harnessSha256Hex(canonicalJson(body))}` });
  const safeRunId = receipt.runId.replace(/[^A-Za-z0-9._-]+/gu, "-");
  const decisionPath = join(input.runtimeDir, `harness-review-row1596-${safeRunId}-${decision.decision}.json`);
  await fileHarnessArtifactStore(decisionPath).write(`${JSON.stringify(decision, null, 2)}\n`);
  const outcome = harnessReviewVerdict({ receipt, decision, sha256Hex: harnessSha256Hex });
  const result: HarnessDecisionResult = {
    runId: receipt.runId,
    decision: decision.decision,
    reviewer: decision.reviewer,
    decisionPath,
    decisionContentHash: decision.contentHash,
    verdict: outcome.verdict,
  };
  if (outcome.verdict.decision !== "promote" || !outcome.candidate) return result;
  const artifactPath = input.artifactPath ?? join(input.runtimeDir, "harness-artifact.md");
  try {
    await access(artifactPath);
  } catch {
    // First apply: the artifact file starts as the incumbent text the run evaluated.
    await fileHarnessArtifactStore(artifactPath).write(receipt.incumbentArtifact?.text ?? "");
  }
  const store = fileHarnessArtifactStore(artifactPath);
  const applyReceipt = await applyPromotedHarnessCandidate({ store, candidate: outcome.candidate, verdict: outcome.verdict });
  const applyReceiptPath = join(input.runtimeDir, `harness-evolution-row1596-${safeRunId}-apply.json`);
  await writeFile(
    applyReceiptPath,
    `${JSON.stringify({ artifactPath, decisionPath, decisionContentHash: decision.contentHash, receipt: applyReceipt }, null, 2)}\n`,
    "utf8",
  );
  const appliedSha256 = harnessSha256Hex(applyReceipt.appliedText);
  const activePointerPath = await writeActiveHarnessPointer(input.runtimeDir, {
    schemaVersion: 1,
    kind: "active-harness",
    runId: receipt.runId,
    candidateId: applyReceipt.candidateId,
    artifactPath,
    applyReceiptPath,
    decisionContentHash: decision.contentHash,
    appliedSha256,
    promotedAt: decision.decidedAt,
  });
  result.applied = { artifactPath, applyReceiptPath, activePointerPath, appliedSha256, priorSha256: harnessSha256Hex(applyReceipt.priorText) };
  return result;
}

/**
 * Restores the artifact text recorded before a promotion byte-identically and removes the active
 * harness pointer when it names this promotion, so agent runtimes stop using the candidate.
 */
export async function rollbackHarnessApply(input: { applyReceiptPath: string; runtimeDir: string }): Promise<{
  rolledBack: string;
  artifactPath: string;
  restoredSha256: string;
  priorSha256: string;
  byteIdentical: boolean;
  activeCleared: boolean;
}> {
  const parsed = JSON.parse(await readFile(input.applyReceiptPath, "utf8")) as { artifactPath?: string; receipt?: HarnessApplyReceipt };
  if (!parsed.artifactPath || !parsed.receipt) throw new HarnessEvolutionRefusal(`Not a harness apply receipt: ${input.applyReceiptPath}.`);
  const store = fileHarnessArtifactStore(parsed.artifactPath);
  await rollbackHarnessCandidate({ store, receipt: parsed.receipt });
  const after = await store.read();
  const activeCleared = await clearActiveHarnessPointer(input.runtimeDir, input.applyReceiptPath);
  return {
    rolledBack: parsed.receipt.candidateId,
    artifactPath: parsed.artifactPath,
    restoredSha256: harnessSha256Hex(after),
    priorSha256: harnessSha256Hex(parsed.receipt.priorText),
    byteIdentical: after === parsed.receipt.priorText,
    activeCleared,
  };
}
