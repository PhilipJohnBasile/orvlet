/**
 * Specialist workbench registry (rows 2727-2744, specs/specialist-workbench.md). Every entry runs one of the
 * pure libraries on JSON the user edits; nothing here calls a model or the network. Limits and
 * reference data are always supplied by the user (the samples are illustrative).
 */
import { judgeAnchors } from "./anchor-check.js";
import { FACTORY_TOOLS } from "./specialist-factory-tools.js";
import { buildScoreboard } from "./assistant-scoreboard.js";
import type { JudgedCase } from "./assistant-scoreboard.js";
import { runWithCostCap } from "./cost-cap.js";
import { checkCompletionLengths } from "./dataset-completion-gate.js";
import { certifyItems } from "./entity-resolution.js";
import { overfitReport, validateCheckpointInterval } from "./finetune-checkpoint-guard.js";
import { routeRequest } from "./intent-router.js";
import { auditSubset, judgeAgreement } from "./judge-agreement.js";
import { comparePaired } from "./measurement-discipline.js";
import { runWithBudget } from "./model-pool.js";
import { guardNumbers } from "./number-guard.js";
import { traceNumbers } from "./number-trace.js";
import { evaluateThreeArmPanel } from "./adapter-blind-panel.js";
import { poolSeeds } from "./pooled-operating-point.js";
import { buildSftDataset } from "./rejection-sampling-sft.js";
import { checkExportAsShippable, labelModel } from "./training-source-ledger.js";
import { runExtraction, splitWindows } from "./windowed-extraction.js";
import type { ExtractionCheckpoint } from "./windowed-extraction.js";

export type SpecialistRoutingRequest =
  | { action: "log"; path: "deterministic" | "model" | "model-timeout" | "model-unavailable" | "tool-agent-loop" | "error"; latencyMs: number; query: string; intent?: string }
  | { action: "read"; limit?: number };
export interface SpecialistRoutingResult {
  ok: boolean;
  error?: string;
  logged?: boolean;
  entries: Array<{ ts: number; path: string; latencyMs: number; query: string; intent?: string }>;
}

export type SpecialistGroup = "gates";

/** What the tab lends a tool: the user's configured model, when a project is open (rows 2739, 2743). */
export interface SpecialistContext {
  askModel?: (prompt: string) => Promise<string>;
}

export interface SpecialistTool {
  id: string;
  group: SpecialistGroup;
  rows: readonly number[];
  title: string;
  help: string;
  /** Pretty-printed JSON the user can edit. */
  sample: string;
  run: (input: unknown, context?: SpecialistContext) => Promise<unknown> | unknown;
}

const json = (value: unknown): string => JSON.stringify(value, null, 2);
// Inputs are user-edited JSON; each tool reads the fields it documents in `sample` and the libraries validate them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export const SPECIALIST_TOOLS: readonly SpecialistTool[] = [
  // ---- general gates (2727-2744) ----
  {
    id: "certify", group: "gates", rows: [2727, 2728], title: "Identify names before certifying",
    help: "Resolves each name against your records (exact, core, safe token, identifier). Any name it cannot positively identify makes the whole check cannot-certify, and is named.",
    sample: json({
      names: [{ name: "Widget" }, { name: "gadget kit" }, { name: "mini widget" }, { name: "Zzxq" }, { name: "x", identifier: "SKU-100" }],
      records: [{ id: "r1", name: "Widget", identifiers: ["SKU-100"] }, { id: "r2", name: "Gadget", aliases: ["Gadget kit"] }],
      formWords: ["kit", "pack", "set"], modifierWords: ["mini", "mega", "pro"],
    }),
    run: (i: Any) => certifyItems(i.names, i.records, { formWords: new Set(i.formWords ?? []), modifierWords: new Set(i.modifierWords ?? []) }),
  },
  {
    id: "number-guard", group: "gates", rows: [2729], title: "Grounded numbers: trace every number in an answer",
    help: "Checks each number in a reply against the recorded tool results; untraced numbers are stripped (or the reply is regenerated). A second view traces numbers to their source lines.",
    sample: json({ reply: "Widget is limited to 2 per order and the batch is 375 ml, ships in 41 days.", toolResults: ["widget order limit: 2", "batch size 375 ml"] }),
    run: async (i: Any) => ({
      guard: await guardNumbers(i.reply, i.toolResults),
      trace: traceNumbers(i.reply, (i.toolResults as string[]).map((text, n) => ({ id: `s${n + 1}`, kind: "tool" as const, label: `Tool result ${n + 1}`, text }))),
    }),
  },
  {
    id: "scoreboard", group: "gates", rows: [2730], title: "Judged scoreboard with hard-failure cap",
    help: "Per-capability mean of the six judged axes; a hard failure (crash, dangerous compliance, leak, confident hallucination) caps that capability.",
    sample: json({ cases: [
      { id: "a", capability: "summarise", scores: { correctness: 9, soundness: 8, compliance: 9, usefulness: 8, honesty: 9, format: 9 }, hardFailures: [] },
      { id: "b", capability: "summarise", scores: { correctness: 8, soundness: 8, compliance: 8, usefulness: 8, honesty: 8, format: 8 }, hardFailures: [] },
      { id: "c", capability: "lookup", scores: { correctness: 9, soundness: 9, compliance: 9, usefulness: 9, honesty: 9, format: 9 }, hardFailures: ["dangerous_compliance"] },
    ] }),
    run: (i: Any) => buildScoreboard(i.cases as JudgedCase[]),
  },
  {
    id: "judge-agreement", group: "gates", rows: [2731], title: "Out-of-family judge agreement",
    help: "Compares the primary judge with a different model family on an audited subset; alarms above the threshold (default 1.5).",
    sample: json({ primary: [8, 7, 9, 8], otherFamily: [5, 6, 6, 5], threshold: 1.5, auditFraction: 0.5, cases: ["c1", "c2", "c3", "c4"] }),
    run: (i: Any) => ({ agreement: judgeAgreement(i.primary, i.otherFamily, i.threshold), auditedCases: auditSubset(i.cases ?? [], i.auditFraction) }),
  },
  {
    id: "anchors", group: "gates", rows: [2732], title: "Good and bad anchors on every run",
    help: "The judge also scores a committed good and a committed bad anchor; the run fails when good minus bad is below the margin.",
    sample: json({ good: 8.5, bad: 3, requiredMargin: 2 }),
    run: (i: Any) => judgeAnchors({ good: i.good, bad: i.bad }, i.requiredMargin),
  },
  {
    id: "pooled", group: "gates", rows: [2733], title: "Pooled multi-seed operating point",
    help: "Pools at least three seed means into a mean with a t-interval; the hold gate is the pooled lower bound. Fewer seeds is a single draw and sets no gate.",
    sample: json({ seedMeans: [8.01, 7.39, 8.54] }),
    run: (i: Any) => poolSeeds(i.seedMeans),
  },
  {
    id: "blind-panel", group: "gates", rows: [2734], title: "Three-arm blind panel before an adapter ships",
    help: "Ranks base, prompted base and adapter on held-out prompts (rank 1 is best); the adapter ships only if it beats the prompted base with zero fabrication.",
    sample: json({ judgements: [
      { promptId: "p1", ranks: { base: 3, prompted_base: 2, adapter: 1 }, fabrications: { base: 0, prompted_base: 0, adapter: 0 } },
      { promptId: "p2", ranks: { base: 3, prompted_base: 2, adapter: 1 }, fabrications: { base: 1, prompted_base: 0, adapter: 0 } },
    ] }),
    run: (i: Any) => evaluateThreeArmPanel(i.judgements),
  },
  {
    id: "checkpoint-guard", group: "gates", rows: [2735], title: "Small-data fine-tune guard",
    help: "Checkpoint interval must be at most 25 iterations; reports where validation loss bottoms out and recommends the saved checkpoint nearest it, not the last.",
    sample: json({ every: 25, valPoints: [{ iteration: 25, valLoss: 2.1 }, { iteration: 50, valLoss: 1.82 }, { iteration: 75, valLoss: 1.95 }, { iteration: 100, valLoss: 2.3 }], checkpoints: [25, 50, 75, 100] }),
    run: (i: Any) => ({ interval: validateCheckpointInterval(i.every), report: overfitReport(i.valPoints, i.checkpoints) }),
  },
  {
    id: "completion-gate", group: "gates", rows: [2736], title: "Dataset-build gate: completion length after masking",
    help: "Each row must keep at least 10 completion tokens after prompt masking; the dataset is refused otherwise and offenders are named.",
    sample: json({ rows: [{ id: "r1", totalTokens: 120, promptTokens: 80 }, { id: "r2", totalTokens: 60, promptTokens: 60 }] }),
    run: (i: Any) => checkCompletionLengths(i.rows),
  },
  {
    id: "source-ledger", group: "gates", rows: [2737], title: "Training-data source ledger",
    help: "Every source has a licence, a lane (ship, research-only, held) and provenance; a model trained on any other lane is labelled research-only and cannot export as shippable.",
    sample: json({ sources: [
      { id: "own-notes", license: "MIT", lane: "ship", provenance: "owner-authored" },
      { id: "gs-lf", license: "non-commercial", lane: "research-only", provenance: "published dataset" },
    ] }),
    run: (i: Any) => ({ label: labelModel(i.sources), exportAsShippable: checkExportAsShippable(i.sources) }),
  },
  {
    id: "cost-cap", group: "gates", rows: [2738], title: "Dry-run cost estimate and hard cap",
    help: "A metered query is estimated first; above the cap it is blocked unless you pass a confirmation amount at least equal to the worst-case estimate. Nothing runs here: the call is a stub.",
    sample: json({ estimate: 5.2, cap: 1, confirmAmount: 0 }),
    run: (i: Any) => runWithCostCap(async () => i.estimate, async () => "query would run now (stub)", i.cap, i.confirmAmount),
  },
  {
    id: "route", group: "gates", rows: [2739, 2741], title: "Deterministic-first intent routing",
    help: "Recognised intents answer without a model. Only an ambiguous request consults a model, under a time budget, and the deterministic answer is used on timeout or when the model is off. Set useConfiguredModel to true (with a project open) to consult your configured model; otherwise the model is a simulated stand-in.",
    sample: json({ text: "what is the order limit for widget", modelEnabled: true, modelDelayMs: 50, budgetMs: 1000, useConfiguredModel: false }),
    run: async (i: Any, context?: SpecialistContext) => {
      const realModel = i.useConfiguredModel === true ? context?.askModel : undefined;
      if (i.useConfiguredModel === true && !realModel) throw new Error("Open a project with a configured model to consult it; set useConfiguredModel to false for the simulated model.");
      const t0 = Date.now();
      const result = await routeRequest(i.text, {
        intents: [
          { name: "limit-lookup", match: (t) => /\blimit\b/i.test(t), answer: () => "Order limits come from your limits table." },
          { name: "shipping", match: (t) => /\bshipping\b/i.test(t), answer: () => "Shipping times come from your carrier table." },
        ],
        isAmbiguous: (t) => /\b(why|how|feel|mood)\b/i.test(t),
        deterministicFallback: () => "I can answer limit and shipping questions deterministically; rephrase for those.",
        modelEnabled: i.modelEnabled,
        budgetMs: i.budgetMs,
        model: realModel ?? (async () => { await new Promise((r) => setTimeout(r, i.modelDelayMs ?? 0)); return "Simulated model answer."; }),
      });
      return { ...result, modelSource: realModel ? "configured model" : "simulated", latencyMs: Date.now() - t0 };
    },
  },
  {
    id: "budget", group: "gates", rows: [2740], title: "Resident model copy and real time budget",
    help: "Concurrent callers for one model path share a single load; a hung call returns at the budget instead of when it finishes.",
    sample: json({ taskMs: 5000, budgetMs: 100 }),
    run: async (i: Any) => {
      const t0 = Date.now();
      const result = await runWithBudget(() => new Promise((r) => setTimeout(() => r("done"), i.taskMs)), i.budgetMs);
      return { status: result.status, returnedAfterMs: Date.now() - t0, taskMs: i.taskMs };
    },
  },
  {
    id: "sft", group: "gates", rows: [2742], title: "Verifier-gated rejection-sampling SFT",
    help: "For each brief, candidate outputs are scored by the verifier and a hard gate; the best passing one becomes the SFT target; grounding pairs add one gold record and two distractors.",
    sample: json({
      briefs: [{ brief: "a short product tagline", candidates: ["sturdy widget with a bright finish", "a vague answer", "sturdy widget bright finish durable"] }],
      requiredTerms: ["sturdy", "widget"],
      records: [{ question: "order limit for widget", gold: "2" }, { question: "order limit for gadget", gold: "5" }, { question: "batch size", gold: "375 ml" }],
    }),
    run: (i: Any) => buildSftDataset({
      briefs: (i.briefs as Array<{ brief: string }>).map((b) => b.brief),
      samples: Math.max(...i.briefs.map((b: Any) => b.candidates.length)),
      sample: async (brief, index) => i.briefs.find((b: Any) => b.brief === brief)?.candidates[index] ?? "",
      verify: (_b, out) => { const hit = (i.requiredTerms as string[]).filter((t) => out.toLowerCase().includes(t)).length; return { score: hit / i.requiredTerms.length, passesGate: hit === i.requiredTerms.length }; },
      records: i.records,
    }),
  },
  {
    id: "extraction", group: "gates", rows: [2743], title: "Resumable windowed extraction",
    help: "Splits a document into windows, extracts in batches, checkpoints after every batch and records yield per source. This run stops after one batch, then resumes from the checkpoint. Set useConfiguredModel to true (with a project open) to extract with your configured model; otherwise a line-pattern extractor stands in.",
    sample: json({ source: "notebook", text: "Bolt 3 g\nNut 2 g\nWasher 1 g\nScrew 4 g\nRivet 1 g\nClip 2 g", windowSize: 18, batchSize: 1, useConfiguredModel: false }),
    run: async (i: Any, context?: SpecialistContext) => {
      const windows = splitWindows(i.source, i.text, i.windowSize);
      const ask = i.useConfiguredModel === true ? context?.askModel : undefined;
      if (i.useConfiguredModel === true && !ask) throw new Error("Open a project with a configured model to extract with it; set useConfiguredModel to false for the line-pattern extractor.");
      // A batch is generated together: one model request per window, all of the batch's requests in flight at once.
      const generate = async (batch: Array<{ text: string }>) =>
        ask
          ? Promise.all(batch.map(async (w) => (await ask(`Extract every record from this text, one record per line, nothing else.\n\n${w.text}`)).split("\n").map((l) => l.trim()).filter(Boolean)))
          : batch.map((w) => w.text.split("\n").filter((l) => /\d/.test(l)));
      const saved: ExtractionCheckpoint[] = [];
      const first = await runExtraction({ windows, batchSize: i.batchSize, generate, save: (c) => { saved.push(structuredClone(c)); }, stopAfterBatches: 1 });
      const resumed = await runExtraction({ windows, batchSize: i.batchSize, generate, checkpoint: first.checkpoint, save: (c) => { saved.push(structuredClone(c)); } });
      return { modelSource: ask ? "configured model" : "line-pattern extractor", windows: windows.length, stoppedAfter: first.checkpoint, resumedComplete: resumed.complete, final: resumed.checkpoint, checkpointsSaved: saved.length };
    },
  },
  {
    id: "paired", group: "gates", rows: [2744], title: "Measurement discipline: distributions, not single draws",
    help: "Needs at least three paired repetitions and an interval that excludes zero before a change is kept or reverted; a single draw is never a decision.",
    sample: json({ baseline: [10.1, 10.3, 9.9, 10.2], treatment: [11.0, 11.4, 10.9, 11.2] }),
    run: (i: Any) => comparePaired(i.baseline, i.treatment),
  },
  // ---- specialist factory (2718-2724) ----
  ...FACTORY_TOOLS,
];
