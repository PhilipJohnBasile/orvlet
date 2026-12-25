#!/usr/bin/env node
// Row 2761 driver (specs/specialist-factory.md): grows a verified specialist from a folder of material
// using an OpenAI-compatible local endpoint as the teacher and judge-free deterministic gates.
//   node --import tsx scripts/build-specialist.mjs <folder> --base-url http://127.0.0.1:PORT/v1 --model NAME --out <dir> [--attempts 3] [--seed s]
// Modes (--mode): full (default, prompt-only specialist), distill (write distill.jsonl only), panel (three-arm blind
// panel where the specialist arm is a LoRA-trained model served at --trained-url as --trained-model; base and canon
// arms use --base-url/--model, so all arms share the same base weights). Training itself: scripts/train-specialist-lora.mjs.
// <folder> holds: *.md (canon material), gates.json, gold.json {good,bad}, questions.json {train,heldOut}.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { answerWithVerifier, auditGate, buildCanon, labelAnswer, runGate, runPanel } from "../packages/shared/src/specialist-factory.ts";

const args = new Map();
let folder;
for (let index = 2; index < process.argv.length; index += 1) {
  const arg = process.argv[index];
  if (arg.startsWith("--")) args.set(arg.slice(2), process.argv[++index]);
  else folder = resolve(arg);
}
const baseUrl = args.get("base-url");
const model = args.get("model");
const out = resolve(args.get("out") ?? "specialist-out");
if (!folder || !baseUrl || !model) throw new Error("Usage: build-specialist.mjs <folder> --base-url URL --model NAME --out DIR");
const attempts = Number(args.get("attempts") ?? 3);
const seed = args.get("seed") ?? "specialist";
const name = basename(folder);
const read = (file) => JSON.parse(readFileSync(join(folder, file), "utf8"));
const rules = read("gates.json");
const gold = read("gold.json");
const questions = read("questions.json");
const documents = readdirSync(folder).filter((file) => file.endsWith(".md")).map((file) => ({ path: file, text: readFileSync(join(folder, file), "utf8") }));
mkdirSync(out, { recursive: true });

const call = async (messages, { temperature }) => {
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages, temperature, max_tokens: 200, chat_template_kwargs: { enable_thinking: false } }),
  });
  if (!response.ok) throw new Error(`teacher request failed: ${response.status}`);
  const text = (await response.json()).choices[0].message.content ?? "";
  return text.replace(/<think>[\s\S]*?<\/think>/gu, "").trim();
};

const mode = args.get("mode") ?? "full";
const trainedUrl = args.get("trained-url");
const trainedModel = args.get("trained-model");
if (mode === "panel" && (!trainedUrl || !trainedModel)) throw new Error("--mode panel needs --trained-url and --trained-model");
const canon = buildCanon(name, documents);
const audit = auditGate(rules, gold);
const report = { name, model, attempts, seed, audit };
console.error(`gate audit: FP ${audit.falsePositiveRate}, FN ${audit.falseNegativeRate}, usable ${audit.usable} (${audit.reason})`);
if (!audit.usable) {
  report.stopped = "The gate failed its gold audit, so no answer can be labelled verified and nothing is distilled or shipped.";
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 1));
  process.exit(3);
}

const baseSystem = `You write git commit messages. Reply with the commit message only.`;
const canonSystem = `${canon}\n\nReply with the commit message only.`;

// Distillation: keep only gate-verified teacher answers from the training questions.
const dataset = [];
let trainAttemptsTotal = 0;
for (const question of questions.train) {
  const result = await answerWithVerifier({ call, system: canonSystem, question, rules, gateUsable: true, attempts });
  trainAttemptsTotal += result.attempts;
  if (result.label === "verified") dataset.push({ messages: [{ role: "system", content: baseSystem }, { role: "user", content: question }, { role: "assistant", content: result.answer }] });
}
writeFileSync(join(out, "distill.jsonl"), dataset.map((row) => JSON.stringify(row)).join("\n") + "\n");
report.distill = { questions: questions.train.length, kept: dataset.length, attempts: trainAttemptsTotal };

if (mode === "distill") {
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 1));
  console.error(`distilled ${dataset.length}/${questions.train.length} verified examples`);
  process.exit(0);
}

const callAt = (url, modelName) => async (messages, { temperature }) => {
  const response = await fetch(`${url}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: modelName, messages, temperature, max_tokens: 200, chat_template_kwargs: { enable_thinking: false } }),
  });
  if (!response.ok) throw new Error(`request failed: ${response.status}`);
  return ((await response.json()).choices[0].message.content ?? "").replace(/<think>[\s\S]*?<\/think>/gu, "").trim();
};

// Blind panel on held-out questions: base, canon prompt, and the specialist (canon + verifier loop).
const cases = [];
const specialistRuns = [];
for (const question of questions.heldOut) {
  const base = await call([{ role: "system", content: baseSystem }, { role: "user", content: question }], { temperature: 0 });
  const canonOnly = await call([{ role: "system", content: canonSystem }, { role: "user", content: question }], { temperature: 0 });
  const specialist = mode === "panel"
    ? await (async () => {
        // Trained arm: single shot, base system prompt only (no canon, no exemplars); the gate only labels it.
        const answer = await callAt(trainedUrl, trainedModel)([{ role: "system", content: baseSystem }, { role: "user", content: question }], { temperature: 0 });
        return { answer, attempts: 1, failed: runGate(rules, answer).failed ?? [], label: labelAnswer({ gateUsable: true, gateRules: rules, answer }).label };
      })()
    : await answerWithVerifier({ call, system: canonSystem, question, rules, gateUsable: true, attempts });
  specialistRuns.push({ question, label: specialist.label, attempts: specialist.attempts, failed: specialist.failed });
  cases.push({ question, answers: { base, canon: canonOnly, specialist: specialist.answer } });
}
const panel = runPanel(cases, rules, seed);
report.mode = mode;
if (mode === "panel") report.trainedModel = trainedModel;
report.beatsBaseAndCanonStrictly = panel.passRate.specialist > panel.passRate.base && panel.passRate.specialist > panel.passRate.canon;
report.panel = { passRate: panel.passRate, wins: panel.wins, ships: panel.ships, reason: panel.reason, order: panel.order };
report.labels = specialistRuns;
report.sampleAnswers = cases.map((entry) => ({ question: entry.question, ...entry.answers, specialistLabel: labelAnswer({ gateUsable: true, gateRules: rules, answer: entry.answers.specialist }).label }));
writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 1));
writeFileSync(join(out, "specialist.json"), JSON.stringify({ name, canon, rules, gateAudit: audit, distillExamples: dataset.length, shipped: panel.ships, createdWith: model }, null, 1));
console.error(`panel pass rate: base ${panel.passRate.base}, canon ${panel.passRate.canon}, specialist ${panel.passRate.specialist}; ships ${panel.ships}`);
