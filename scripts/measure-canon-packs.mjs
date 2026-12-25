#!/usr/bin/env node
// Rows 2718-2724 real run (specs/specialist-factory.md): measures the nine canon packs against an
// OpenAI-compatible local endpoint. Usage:
//   node --import tsx scripts/measure-canon-packs.mjs --base-url http://127.0.0.1:PORT/v1 --model NAME --out DIR [--runs 4] [--attempts 3]
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BASELINE_PROMPT, CANON_DOMAINS, CANON_PACKS, canonPrompt, canonRules, enableCanon } from "../packages/shared/src/domain-canon-packs.ts";
import {
  RoundLedger, SpecialistRegistry, answerWithVerifier, bandReceipt, compareRoutedToDense, filterTrainingData, fitCompositeReport, measurePassRates, presentAnswer, runGate,
} from "../packages/shared/src/specialist-factory.ts";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].slice(2), process.argv[i + 1]);
const baseUrl = args.get("base-url");
const model = args.get("model");
const out = resolve(args.get("out") ?? "canon-out");
const runs = Number(args.get("runs") ?? 4);
const attempts = Number(args.get("attempts") ?? 3);
if (!baseUrl || !model) throw new Error("Usage: measure-canon-packs.mjs --base-url URL --model NAME --out DIR");
mkdirSync(out, { recursive: true });

const call = async (messages, { temperature }) => {
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages, temperature, max_tokens: 260, chat_template_kwargs: { enable_thinking: false } }),
  });
  if (!response.ok) throw new Error(`request failed: ${response.status}`);
  return ((await response.json()).choices[0].message.content ?? "").replace(/<think>[\s\S]*?<\/think>/gu, "").trim();
};
const ask = (system, question, temperature = 0) => call([{ role: "system", content: system }, { role: "user", content: question }], { temperature });

const report = { model, runs, attempts, domains: {}, summary: {} };
const canonSystems = Object.fromEntries(CANON_DOMAINS.map((domain) => [domain, enableCanon(domain)]));
const dense = CANON_DOMAINS.map((domain) => canonPrompt(CANON_PACKS[domain])).join("\n\n");

// 2724: before/after on the fixed task set (greedy), plus 2718 audit receipts and 2719 banding by the base model.
let beforeTotal = 0, afterTotal = 0, n = 0;
const bandCases = [];
for (const domain of CANON_DOMAINS) {
  const { pack, system, gate } = canonSystems[domain];
  const rules = canonRules(pack);
  let before = 0, after = 0;
  const samples = [];
  for (const task of pack.tasks) {
    const b = await ask(BASELINE_PROMPT, task);
    const a = await ask(system, task);
    const bp = runGate(rules, b).passed, ap = runGate(rules, a).passed;
    before += bp ? 1 : 0; after += ap ? 1 : 0;
    samples.push({ task, baselinePassed: bp, canonPassed: ap, baseline: b, canon: a });
  }
  const measured = await measurePassRates({ call, system: BASELINE_PROMPT, rules, questions: pack.tasks, runs });
  bandCases.push(...measured);
  report.domains[domain] = { audit: { fp: gate.audit.falsePositiveRate, fn: gate.audit.falseNegativeRate, usable: gate.audit.usable }, before, after, tasks: pack.tasks.length, samples, measured };
  beforeTotal += before; afterTotal += after; n += pack.tasks.length;
  console.error(`${domain}: audit FP ${gate.audit.falsePositiveRate} FN ${gate.audit.falseNegativeRate}; before ${before}/${pack.tasks.length} after ${after}/${pack.tasks.length}`);
}
report.summary.canonBeforeAfter = { before: beforeTotal, after: afterTotal, tasks: n };
report.summary.band = bandReceipt(bandCases, { min: 0.25, max: 0.75 });
report.summary.bandNote = `Base-model pass rate over ${runs} runs per task at temperature 0.7 with the baseline prompt; bands are over all ${bandCases.length} tasks.`;

// 2718: a training-data filter built from the audited gate; the receipt carries both rates.
const filter = filterTrainingData(canonSystems.security.gate, [{ answer: CANON_PACKS.security.gold.good[0] }, { answer: CANON_PACKS.security.gold.bad[0] }]);
report.summary.trainingFilterReceipt = { kept: filter.kept.length, dropped: filter.dropped.length, ...filter.receipt };

// 2720: composite of the three single content gates per domain, pooled across the nine golds.
const pooled = { good: CANON_DOMAINS.flatMap((d) => CANON_PACKS[d].gold.good), bad: CANON_DOMAINS.flatMap((d) => CANON_PACKS[d].gold.bad) };
const secRules = canonRules(CANON_PACKS.security);
const single = secRules.map((rule) => ({ id: rule.id, rules: [rule] }));
const composite = fitCompositeReport(single, { good: CANON_PACKS.security.gold.good, bad: CANON_PACKS.security.gold.bad });
report.summary.composite = composite.report;
report.summary.compositeJudgeBytes = JSON.stringify(composite.judgeExport).length;
report.summary.pooledGoldSize = { good: pooled.good.length, bad: pooled.bad.length };

// 2722: routed specialists (canon + verifier) versus one dense prompt holding all nine canons; same model, same size.
const registry = new SpecialistRegistry((question) => ask(BASELINE_PROMPT, question));
for (const domain of CANON_DOMAINS) {
  const { pack, system } = canonSystems[domain];
  const rules = canonRules(pack);
  registry.register({ id: `${domain}-specialist`, domains: [domain], answer: async (question) => (await answerWithVerifier({ call, system, question, rules, gateUsable: true, attempts })).answer });
}
const cases = CANON_DOMAINS.flatMap((domain) => CANON_PACKS[domain].tasks.map((question) => ({ domain, question, rules: canonRules(CANON_PACKS[domain]) })));
const compared = await compareRoutedToDense({ registry, dense: (question) => ask(dense, question), cases });
report.summary.routedVsDense = compared;
report.summary.unroutedTag = (await registry.ask("cooking", "How do I salt pasta water?")).routedTo;

// 2723: status text on three real answers.
const sample = CANON_PACKS.security.tasks[0];
const verifiedRun = await answerWithVerifier({ call, system: canonSystems.security.system, question: sample, rules: secRules, gateUsable: true, attempts });
const unverifiable = await answerWithVerifier({ call, system: BASELINE_PROMPT, question: sample, rules: secRules, gateUsable: false, attempts: 1 });
const failedRun = await answerWithVerifier({ call, system: BASELINE_PROMPT, question: "Reply with exactly the word yes.", rules: secRules, gateUsable: true, attempts: 2 });
report.summary.statusExamples = [verifiedRun, unverifiable, failedRun].map((r) => ({ label: r.label, shown: presentAnswer(r).split("\n")[0] }));

// 2721: ledger demonstration with the measured rounds (teacher answers count as external information).
const ledger = new RoundLedger();
const trace = [];
for (const added of [[{ kind: "teacher_answer", count: 12 }], [], [], [{ kind: "tool_result", count: 3 }], []]) {
  try { trace.push({ start: ledger.startNext() }); ledger.record(added); } catch (error) { trace.push({ refused: String(error.message) }); break; }
}
report.summary.roundLedger = { trace, rounds: ledger.report() };

writeFileSync(resolve(out, "report.json"), JSON.stringify(report, null, 1));
console.error(JSON.stringify(report.summary, (k, v) => (k === "samples" || k === "measured" ? undefined : v)).slice(0, 2500));
