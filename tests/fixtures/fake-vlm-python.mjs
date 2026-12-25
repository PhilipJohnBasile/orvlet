// A stand-in for a Python interpreter with mlx and mlx-vlm, for tests/train-vision-language-product-row1557.test.ts.
// It speaks the vision-language worker protocol (orvlet_train.py vlm-train / vlm-evaluate) and trains nothing.
// Behavior comes from `fake-vlm-python.mode.json` next to the executable:
// {"vlm": true, "stepMs": 20, "iterations": n, "reject": bool, "crash": bool, "evaluation": "pass|fail|tampered|slow|error"}.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const self = process.argv[1];
const mode = existsSync(join(dirname(self), "fake-vlm-python.mode.json")) ? JSON.parse(readFileSync(join(dirname(self), "fake-vlm-python.mode.json"), "utf8")) : {};
const args = process.argv.slice(2).filter((arg) => !["-E", "-s", "-B"].includes(arg));
const command = args[1];
const emit = (event, fields = {}) => process.stdout.write(`${JSON.stringify({ ...fields, event })}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (command === "probe") {
  emit("probe", {
    protocol: 1, python: "3.14.6", executable: self, prefix: dirname(self), virtualEnvironment: true, machine: "arm64",
    packages: { mlx: "0.32.2", "mlx-lm": "0.31.3", ...(mode.vlm === false ? {} : { "mlx-vlm": "0.6.13" }), "mlx-metal": "0.32.2", transformers: "5.17.0", numpy: "2.5.3", safetensors: "0.8.0", sentencepiece: "0.2.2", torch: null, gguf: null },
  });
  process.exit(0);
}

if (command === "facts") {
  // Row 1639: `facts <operation> <request.json>` (specs/learned-facts-row-1639.md). A fact whose answer is
  // "Velmora" leaks; everything else is learned. The bank is a plain JSON file, as the real worker writes.
  const operation = args[2];
  const request = JSON.parse(readFileSync(args[3], "utf8"));
  appendFileSync(join(dirname(self), `fake-facts-${operation}.txt`), "x");
  emit("started", { pid: process.pid });
  const bankPath = join(request.bankDirectory, "bank.json");
  const bank = existsSync(bankPath) ? JSON.parse(readFileSync(bankPath, "utf8")) : null;
  const save = (value) => { mkdirSync(request.bankDirectory, { recursive: true }); writeFileSync(bankPath, JSON.stringify(value)); };
  const serve = (value) => {
    if (value.facts.length === 0) return null;
    mkdirSync(request.adapterDirectory, { recursive: true });
    writeFileSync(join(request.adapterDirectory, "adapters.safetensors"), JSON.stringify(value.facts.map((fact) => fact.id)));
    return "d".repeat(64);
  };
  let result;
  if (operation === "create-bank") {
    if (bank) { emit("error", { code: "bank-exists", message: "A learned-facts bank already exists for this model." }); process.exit(3); }
    save({ protocol: 1, catalogId: request.catalogId, probes: request.probes.map((question, i) => ({ id: `probe-${i}`, question, baseAnswer: "base" })), anchors: [], facts: [], rejected: [] });
    result = { probes: request.probes.length };
  } else if (operation === "learn") {
    const fact = request.fact;
    const leaks = fact.answer === "Velmora";
    const recall = fact.checkQuestions.map((_, index) => ({ factId: fact.id, index, answer: leaks ? "Velmora" : `It is ${fact.answer}.`, recalled: true }));
    if (leaks) {
      bank.rejected.push({ factId: fact.id, reasons: ["leak-probe-changed"], probesChanged: ["probe-0", "probe-1"], at: 2 });
      save(bank);
      result = { factId: fact.id, accepted: false, reasons: ["leak-probe-changed"], probesChanged: ["probe-0", "probe-1"], answerLeaks: [], recall, otherFactsMissed: [], probes: [], baseCheckAnswers: ["?", "?", "?"] };
    } else {
      bank.facts.push({ ...fact, rank: 4, adapterSha256: "e".repeat(64), baseCheckAnswers: ["?", "?", "?"], learnedAt: 1 });
      save(bank);
      result = { factId: fact.id, accepted: true, reasons: [], probesChanged: [], answerLeaks: [], recall, otherFactsMissed: [], probes: [], baseCheckAnswers: ["?", "?", "?"], servedAdapterSha256: serve(bank) };
    }
  } else if (operation === "remove") {
    const removed = bank.facts.find((fact) => fact.id === request.factId);
    if (!removed) { emit("error", { code: "unknown-fact", message: "That fact is not learned." }); process.exit(3); }
    bank.facts = bank.facts.filter((fact) => fact.id !== request.factId);
    save(bank);
    const served = serve(bank);
    if (!served) rmSync(request.adapterDirectory, { recursive: true, force: true });
    result = { factId: removed.id, removed: true, facts: bank.facts.length, removedFactAnswers: [], removedFactStillRecalled: false, checkAnswersRestored: [true, true, true], allCheckAnswersRestored: true, probesChanged: [], servedAdapterSha256: served };
  }
  writeFileSync(request.resultPath, JSON.stringify(result));
  emit("completed", { operation });
  process.exit(0);
}

const job = JSON.parse(readFileSync(args[2], "utf8"));
const attemptsFile = join(dirname(args[2]), `fake-${command}-attempts.txt`);
appendFileSync(attemptsFile, "x");
writeFileSync(join(dirname(args[2]), `fake-${command}-last-job.json`), JSON.stringify(job));
let stop = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { if (chunk.includes("stop")) stop = true; });
process.stdin.on("end", () => { stop = true; });

emit("started", { pid: process.pid });
if (command === "vlm-train" || command === "vlm-grpo-train") {
  if (mode.reject) {
    const rejections = [{ code: "unsupported-architecture", message: "Fake: model type is not qualified." }];
    emit("rejected", { rejections });
    emit("error", { message: "Fake rejection.", rejections });
    process.exit(3);
  }
  emit("admission-started");
  emit("admitted", { modelType: command === "vlm-grpo-train" ? "smolvlm" : "qwen3_vl" });
  const total = job.hyperparameters.iterations;
  let done = 0;
  for (let iteration = 1; iteration <= total; iteration += 1) {
    await sleep(mode.stepMs ?? 20);
    done = iteration;
    emit("progress", { iteration, iterations: total, trainLoss: command === "vlm-grpo-train" && iteration === 1 ? null : 3 / iteration, peakMemoryBytes: 1000 + iteration, elapsedSeconds: iteration * 0.1 });
    if (mode.crash && iteration === 3) process.exit(139);
    if (stop) break;
  }
  mkdirSync(job.adapterDirectory, { recursive: true });
  writeFileSync(join(job.adapterDirectory, "adapters.safetensors"), `weights after ${done}`);
  emit("completed", { adapterDirectory: job.adapterDirectory, iterations: done, stopped: stop ? "stop" : null });
  process.exit(0);
}

if (command === "vlm-grpo-evaluate") {
  // Row 1635: a GRPO held-out reward report (specs/train-vlm-grpo-row-1635.md).
  const fail = mode.evaluation === "fail";
  const trained = join(dirname(args[2]), "fake-vlm-grpo-train-last-job.json");
  const requested = existsSync(trained) ? JSON.parse(readFileSync(trained, "utf8")).hyperparameters.iterations : 4;
  const base = { examples: 30, rewardSum: 6, meanReward: 0.2 };
  const adapter = fail ? { examples: 30, rewardSum: 7, meanReward: 7 / 30 } : { examples: 30, rewardSum: 15, meanReward: 0.5 };
  const gain = adapter.meanReward - base.meanReward;
  const checks = { heldOutRewardGain: gain >= 0.1, chatAnswered: true, allIterationsCompleted: true, appliedUpdates: true };
  const sha = "b".repeat(64);
  const report = {
    protocol: 1, method: "grpo", modelType: "smolvlm", adapterSha256: sha, frozenVisionDigest: sha, processorSha256: sha, evaluationDatasetSha256: sha,
    thresholds: { heldOutRewardGain: 0.1 }, base, adapter, deltas: { heldOutRewardGain: gain },
    checks: mode.evaluation === "tampered" ? { ...checks, heldOutRewardGain: !checks.heldOutRewardGain } : checks,
    training: { completedIterations: requested, requestedIterations: requested, appliedUpdates: 3, skippedBatches: 1, trainRewardFirst: 0.25, trainRewardLast: 0.5 },
    chat: { id: "eval-3-0", question: "How many shapes are in this image? Answer with just the digit.", answer: "3", expected: "3", correct: true },
    passed: Object.values(checks).every(Boolean),
    reload: { adapterTensorsCompared: 10, visionDigestEqual: true },
  };
  writeFileSync(job.reportPath, JSON.stringify(report));
  emit("measured", { which: "adapter", summary: adapter });
  emit("completed", { passed: report.passed });
  process.exit(0);
}

if (command === "vlm-evaluate") {
  if (mode.evaluation === "error") {
    emit("error", { message: "RuntimeError: fake evaluation failure" });
    process.exit(1);
  }
  if (mode.evaluation === "slow") await sleep(30_000);
  const summary = (imageCorrect, controlCorrect, textCorrect, nll) => ({
    imageExamples: 18, imageCorrect, imageAccuracy: imageCorrect / 18, controlExamples: 18, controlCorrect, controlAccuracy: controlCorrect / 18,
    textExamples: 12, textCorrect, textAccuracy: textCorrect / 12, textMeanNll: nll,
  });
  const fail = mode.evaluation === "fail";
  const base = summary(0, 0, 11, 0.37);
  const adapter = summary(fail ? 2 : 18, 0, 11, 0.2);
  const gain = adapter.imageAccuracy - base.imageAccuracy;
  const checks = { imageAccuracyGain: gain >= 0.25, counterfactualGap: adapter.imageAccuracy - adapter.controlAccuracy >= 0.25, textAccuracyDrop: true, textNllRise: true };
  const trained = join(dirname(args[2]), "fake-vlm-train-last-job.json");
  const requested = existsSync(trained) ? JSON.parse(readFileSync(trained, "utf8")).hyperparameters.iterations : 4;
  const sha = "a".repeat(64);
  const report = {
    protocol: 1, modelType: "qwen3_vl", adapterSha256: sha, frozenVisionDigest: sha, processorSha256: sha, evaluationDatasetSha256: sha,
    thresholds: { imageAccuracyGain: 0.25, counterfactualGap: 0.25, textAccuracyDropMax: 0.1, textNllRiseMax: 0.5 },
    base, adapter,
    deltas: { imageAccuracyGain: gain, counterfactualGap: adapter.imageAccuracy - adapter.controlAccuracy, textAccuracyDrop: 0, textNllRise: -0.17 },
    checks: mode.evaluation === "tampered" ? { ...checks, imageAccuracyGain: false } : checks,
    training: { completedIterations: requested, requestedIterations: requested },
    passed: Object.values(checks).every(Boolean),
    reload: { adapterTensorsCompared: 10, visionDigestEqual: true },
  };
  writeFileSync(job.reportPath, JSON.stringify(report));
  emit("measured", { which: "adapter", summary: adapter });
  emit("completed", { passed: report.passed });
  process.exit(0);
}
process.exit(2);
