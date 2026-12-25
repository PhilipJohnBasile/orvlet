// A stand-in for a Python interpreter with mlx-lm, for tests/train-and-export.test.ts. It speaks the
// Train and export worker protocol (packages/desktop/native/train-worker/orvlet_train.py): argv is
// `-E -s -B <script> probe|train|fuse|evaluate|evaluate-set|verify-bundle|palettize-coreml <job.json>`, or llama.cpp's converter script. Behavior comes from `fake-train-python.mode.json`
// next to the executable: {"python": "3.14.6", "mlxLm": "0.31.3", "crash": "never|once|always",
// "stepMs": 20}. Nothing here trains anything.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const self = process.argv[1];
const modeFile = join(dirname(self), "fake-train-python.mode.json");
const mode = existsSync(modeFile) ? JSON.parse(readFileSync(modeFile, "utf8")) : {};
const args = process.argv.slice(2).filter((arg) => !["-E", "-s", "-B"].includes(arg));
const command = args[1];
const emit = (event, fields = {}) => process.stdout.write(`${JSON.stringify({ ...fields, event })}\n`);

if (command === "probe") {
  emit("probe", {
    protocol: 1,
    python: mode.python ?? "3.14.6",
    executable: self,
    prefix: dirname(self),
    virtualEnvironment: true,
    machine: "arm64",
    packages: { mlx: "0.32.2", "mlx-lm": mode.mlxLm ?? "0.31.3", "mlx-metal": "0.32.2", transformers: "5.17.0", numpy: "2.5.3", safetensors: "0.8.0", sentencepiece: "0.2.2", torch: mode.torch ?? null, gguf: null, coremltools: mode.coremltools ?? null, tokenizers: "0.23.2" },
    ...(mode.architectures ? { mlxLmArchitectures: mode.architectures } : {}),
  });
  process.exit(0);
}

// llama.cpp's converter: `convert_hf_to_gguf.py <model> --outfile <file> --outtype f16`.
if (args[0]?.endsWith("convert_hf_to_gguf.py")) {
  writeFileSync(args[args.indexOf("--outfile") + 1], `GGUF f16 of ${readFileSync(join(args[1], "config.json"), "utf8")}`);
  process.exit(0);
}

const job = JSON.parse(readFileSync(args[2], "utf8"));
if (command === "evaluate-set") {
  // Row 1614 set evaluation (orvlet_set_evaluation_row1614.py): hashes the file it scores like the
  // worker, refuses a hash Main did not see, and reports a per-row loss taken from the mode file
  // ("setLoss": {"<adapter folder>": value}), default 1. Nothing is scored for real.
  emit("started", { pid: process.pid });
  const { createHash } = await import("node:crypto");
  const bytes = readFileSync(job.evaluationSetPath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== job.expectedSHA256) {
    emit("error", { message: "ValueError: The held-out split changed after Main inspected it." });
    process.exit(1);
  }
  const rows = bytes.toString("utf8").split("\n").filter((line) => line.trim()).slice(0, job.maxExamples);
  const base = mode.setLoss?.[job.adapterDirectory.split("/").pop()] ?? 1;
  const perExampleLoss = rows.map((_, index) => base + (index % 5) * 0.01);
  const mean = perExampleLoss.reduce((sum, value) => sum + value, 0) / perExampleLoss.length;
  emit("set-evaluation", { result: { version: 1, evaluationSetSHA256: digest, examples: rows.length, tokens: rows.length * 10, meanTokenLoss: mean, perExampleLoss } });
  emit("completed");
  process.exit(0);
}
if (command === "verify-bundle") {
  // Row 2639 (orvlet_bundle_verify_row2639.py): checks the staged adapter exists like the worker would
  // load it and answers the fixed prompt; "bundleVerify": "fail" reports the worker's error instead.
  emit("started", { pid: process.pid });
  if (mode.bundleVerify === "fail" || !existsSync(join(job.adapterDirectory, "adapters.safetensors"))) {
    emit("error", { message: "RuntimeError: The adapter's weights are all zero; it would not change the model." });
    process.exit(1);
  }
  const prompt = "Reply with one short sentence: what is two plus two?";
  const { createHash } = await import("node:crypto");
  emit("bundle-verification", {
    result: { version: 1, device: "cpu", adapterLayers: 8, prompt, promptSHA256: createHash("sha256").update(prompt).digest("hex"), answer: "Two plus two is four.", answerTokens: 6, seconds: 0.5, logitsFinite: true },
  });
  emit("completed");
  process.exit(0);
}
if (command === "palettize-coreml") {
  // Core ML palettization (orvlet_coreml_palettize.py): checks the job like the worker, writes the
  // compiled-model layout under <output>.partial and renames it; "palettize": "fail" reports an error.
  emit("started", { pid: process.pid });
  const sentences = readFileSync(job.textPath, "utf8").split("\n").filter((line) => line.trim());
  if (!["ptq", "trainingAware"].includes(job.mode) || ![2, 3, 4, 6, 8].includes(job.bits) || ![0, 16, 32, 64].includes(job.groupSize) || sentences.length < 10 || existsSync(job.outputDirectory)) {
    emit("error", { message: "ValueError: fake worker refused the job" });
    process.exit(1);
  }
  if (mode.palettize === "fail") {
    emit("error", { message: "RuntimeError: fake palettization failure" });
    process.exit(1);
  }
  const staging = `${job.outputDirectory}.partial`;
  mkdirSync(join(staging, "model.mlmodelc", "weights"), { recursive: true });
  writeFileSync(join(staging, "model.mlmodelc", "coremldata.bin"), "fake");
  writeFileSync(join(staging, "model.mlmodelc", "model.mil"), "fake");
  writeFileSync(join(staging, "model.mlmodelc", "weights", "weight.bin"), "fake");
  for (const name of ["config.json", "tokenizer.json", "sentence_bert_config.json"]) {
    if (existsSync(join(job.sourceDirectory, name))) writeFileSync(join(staging, name), readFileSync(join(job.sourceDirectory, name)));
  }
  const holdout = sentences.filter((_, index) => index % 5 === 0).length;
  writeFileSync(join(staging, "palettization.json"), JSON.stringify({ object: "orvlet.coreml-palettization", mode: job.mode, bits: job.bits, groupSize: job.groupSize, sentences: { total: sentences.length, holdout }, steps: job.steps ?? null }));
  renameSync(staging, job.outputDirectory);
  emit("completed", { outputDirectory: job.outputDirectory, summary: `fake ${job.mode} ${job.bits}-bit: held-out mean cosine to fp32 0.9876 on ${holdout} sentences`, elapsedSeconds: 1 });
  process.exit(0);
}
if (command === "fuse") {
  emit("started", { pid: process.pid });
  mkdirSync(job.outputDirectory, { recursive: true });
  writeFileSync(join(job.outputDirectory, "config.json"), JSON.stringify({ model_type: "qwen3", fused: true, dequantize: Boolean(job.dequantize) }));
  writeFileSync(join(job.outputDirectory, "model.safetensors"), "weights");
  emit("completed", { outputDirectory: job.outputDirectory });
  process.exit(0);
}

if (command === "evaluate") {
  // Echoes Main's split binding with fixed objective values; "evaluation": "fail" exits without a result.
  emit("started", { pid: process.pid });
  if (mode.evaluation === "fail") {
    emit("error", { message: "RuntimeError: fake evaluation failure" });
    process.exit(1);
  }
  const value = (number) => ({ status: "measured", value: number });
  writeFileSync(job.resultPath, JSON.stringify({
    version: 1,
    splitSHA256: job.splitSHA256,
    evaluatedExamples: job.maxExamples,
    measurements: { baseModel: value(2.5), trainedAdapter: value(1.25), reloadedFusedModel: value(1.25) },
    // "greedy": {"adapter": [[ids]], "fused": [[ids]]} returns the output comparison tokens.
    ...(mode.greedy ? { greedyOutputs: { status: "measured", maxNewTokens: 32, trainedAdapter: mode.greedy.adapter, reloadedFusedModel: mode.greedy.fused } } : {}),
    // A GGUF export: the reload statistics exist only when Main named a GGUF file and its converter input.
    ...(job.gguf
      ? {
          gguf: existsSync(job.gguf.path) && existsSync(join(job.gguf.configDirectory, "config.json")) && job.fusedModelPath === job.gguf.configDirectory
            ? {
                tensors: { status: "measured", compared: 310, identical: 310, maxAbsDifference: 0 },
                tokenizer: { status: "measured", ggufTokens: 151936, vocabularyTokens: 151669, matching: 151669 },
              }
            : { tensors: { status: "missing", reason: "no GGUF" }, tokenizer: { status: "missing", reason: "no GGUF" } },
        }
      : {}),
  }));
  emit("completed");
  process.exit(0);
}

// mtp-train (row 523): the MTP-head worker's events and files, `orvlet_mtp_adapter.py`'s layout.
if (command === "mtp-train") {
  const { createHash } = await import("node:crypto");
  writeFileSync(join(dirname(args[2]), `mtp-job-${Date.now()}-${process.pid}.json`), JSON.stringify(job));
  if (mode.mtpRefuse) {
    emit("error", { message: "The native MTP drafter supports one Qwen MTP layer in this release." });
    process.exit(3);
  }
  const total = job.iterations;
  let iteration = job.startIteration ?? 0;
  let request = null;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    for (const line of chunk.split("\n")) if (line.trim() === "pause" || line.trim() === "stop") request = line.trim();
  });
  const save = (at, keep = true) => {
    mkdirSync(job.adapterDirectory, { recursive: true });
    const bytes = `mtp adapter weights at ${at}`;
    writeFileSync(join(job.adapterDirectory, "mtp-adapters.safetensors"), bytes);
    const file = `${String(at).padStart(7, "0")}_mtp-adapters.safetensors`;
    if (keep) writeFileSync(join(job.adapterDirectory, file), bytes);
    const sha = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(job.adapterDirectory, "orvlet-mtp-adapter.json"), JSON.stringify({
      format: "orvlet.mtp-adapter", version: 1, baseModel: job.baseModel, modelType: "qwen3_5", mtpDepth: 1,
      baseCheckpointSHA256: "a".repeat(64), tokenizerSHA256: "b".repeat(64), datasetSHA256: "c".repeat(64),
      weightsFile: "mtp-adapters.safetensors", weightsSHA256: mode.mtpTamper ? "d".repeat(64) : sha, weightsBytes: bytes.length,
      checkpointFile: keep ? file : null, checkpointIteration: at, fineTuneType: "mtp-lora", rank: job.hyperparameters.rank,
      scale: job.hyperparameters.scale, targets: ["mtp.fc"], hyperparameters: job.hyperparameters,
    }));
    if (keep) emit("checkpoint", { iteration: at, file });
  };
  emit("dataset", { trainExamples: 12, validExamples: 4 });
  emit("started", { pid: process.pid, iterations: total, startIteration: iteration, trainableParameters: 122880, loraTargets: ["fc"], frozenQuantizedLinears: ["layers.0.mlp.down_proj"] });
  const step = () => {
    iteration += 1;
    emit("progress", { iteration, iterations: total, trainLoss: 2 / iteration, learningRate: 3e-5, tokensPerSecond: 900, peakMemoryBytes: 5_000_000_000, elapsedSeconds: iteration * 0.02 });
    if (iteration % job.saveEvery === 0 && iteration < total) save(iteration);
    if (request) {
      save(iteration);
      emit(request === "pause" ? "paused" : "stopped", { iteration });
      process.exit(0);
    }
    if (iteration >= total) {
      save(total, false);
      emit("completed", { iteration: total, file: "mtp-adapters.safetensors", finalTrainLoss: 2 / total, peakMemoryBytes: 5_100_000_000, elapsedSeconds: total * 0.02 });
      process.exit(0);
    }
    setTimeout(step, mode.stepMs ?? 20);
  };
  setTimeout(step, mode.stepMs ?? 20);
} else {
// train: count attempts in the job folder so "once" crashes only the first time.
const attemptsFile = join(dirname(args[2]), "fake-attempts.txt");
appendFileSync(attemptsFile, "x");
const attempt = readFileSync(attemptsFile, "utf8").length;
writeFileSync(join(dirname(args[2]), `job-attempt-${attempt}.json`), JSON.stringify(job));
const total = job.iterations;
let iteration = job.startIteration ?? 0;
let request = null;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  for (const line of chunk.split("\n")) if (line.trim() === "pause" || line.trim() === "stop") request = line.trim();
});
process.stdin.on("end", () => {
  request ??= "stop";
});
const save = (at) => {
  mkdirSync(job.adapterDirectory, { recursive: true });
  const bytes = `adapter weights at ${at}`;
  writeFileSync(join(job.adapterDirectory, "adapters.safetensors"), bytes);
  const file = `${String(at).padStart(7, "0")}_adapters.safetensors`;
  writeFileSync(join(job.adapterDirectory, file), bytes);
  writeFileSync(join(job.adapterDirectory, "adapter_config.json"), JSON.stringify({ fine_tune_type: "lora", num_layers: 2, lora_parameters: { rank: 4, scale: 10, dropout: 0 } }));
  // mode.exactState (row 2809): the checkpoint carries the full-state manifest like the real worker's.
  if (mode.exactState) writeFileSync(join(job.adapterDirectory, `${String(at).padStart(7, "0")}_trainstate.json`), JSON.stringify({ iteration: at }));
  emit("checkpoint", { iteration: at, file, ...(mode.exactState ? { exactState: true } : {}) });
};
// mode.validation: a held-out loss that depends only on the run's hyperparameters, best at lr 3e-4, rank 16, batch 4
// (row 2810); mode.validationExamples overrides the held-out count per batch size ({"2": 0}).
const heldOut = mode.validation ? ((mode.validationExamples ?? {})[String(job.hyperparameters.batchSize)] ?? 2) : 0;
emit("dataset", { trainExamples: 16, validExamples: heldOut, trainTokens: 640, validTokens: heldOut * 20, longestExampleTokens: 47, truncatedExamples: 0 });
emit("started", {
  startIteration: iteration, iterations: total, pid: process.pid,
  phaseSeconds: { imports: 0.4, load: 1.25, dataset: 0.05 },
  ...(mode.backendError ? { backendError: mode.backendError } : { backend: { device: "Device(gpu, 0)", metal: true, deviceName: "Fake GPU", mlx: "0.32.2", mlxLm: "0.31.3" } }),
});
const step = () => {
  iteration += 1;
  // mode.stepLog (row 2809): every executed iteration is appended, so a test can prove no step ran twice or was lost.
  if (mode.stepLog) appendFileSync(join(dirname(args[2]), "steps.log"), `${iteration}\n`);
  emit("progress", {
    iteration, iterations: total, trainLoss: 5 / iteration, learningRate: 1e-4, iterationsPerSecond: 20, tokensPerSecond: 3000,
    trainedTokens: iteration * 100, peakMemoryBytes: 700_000_000 + iteration, activeMemoryBytes: 600_000_000 + iteration,
    elapsedSeconds: iteration * 0.05,
  });
  const crash = mode.crash === "always" || (mode.crash === "once" && attempt === 1);
  if (crash && iteration >= (job.startIteration ?? 0) + 2) process.exit(139);
  if (iteration % job.saveEvery === 0 && iteration < total) save(iteration);
  if (request) {
    save(iteration);
    emit(request === "pause" ? "paused" : "stopped", { iteration });
    process.exit(0);
  }
  if (iteration >= total) {
    save(total);
    // `validate` mode: a held-out loss that rises with the learning rate, so a sweep has a known winner.
    if (mode.validate) emit("validation", { iteration: total, validLoss: 1 + (job.hyperparameters?.learningRate ?? 1e-4) * 1000 });
    // `validation` mode (row 2810): a held-out loss best at learning rate 3e-4, rank 16, batch 4, and no
    // held-out evaluation at all when the run's split has no held-out examples.
    if (mode.validation && heldOut > 0) {
      const hp = job.hyperparameters ?? {};
      const loss = 1 + Math.abs(Math.log10((hp.learningRate ?? 1e-4) / 3e-4)) + Math.abs((hp.rank ?? 8) - 16) * 0.01 + Math.abs((hp.batchSize ?? 4) - 4) * 0.05;
      emit("validation", { iteration: total, validLoss: loss });
    }
    emit("completed", { iteration: total, finalTrainLoss: 5 / total, peakMemoryBytes: 800_000_000, elapsedSeconds: total * 0.05, phaseSeconds: { train: total * 0.05, save: 0.01 } });
    process.exit(0);
  }
  setTimeout(step, mode.stepMs ?? 20);
};
setTimeout(step, mode.stepMs ?? 20);
}
