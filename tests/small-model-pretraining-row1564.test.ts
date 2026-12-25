// Row 1564: bounded small-model and tokenizer pretraining experiments.
// Run with: pnpm exec tsx --test tests/small-model-pretraining-row1564.test.ts
// The supervisor tests start the real Python worker (python3 with MLX, no model download, no network).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import test, { after } from "node:test";
import {
  describePretrainingReport,
  pretrainingAttestationSchema,
  pretrainingExperimentDraftSchema,
  pretrainingReportSchema,
  trainingRequestSchema,
  type PretrainingReport,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import {
  attestPretrainingExperiment,
  listPretrainingExperiments,
  readPretrainingReport,
} from "../packages/desktop/src/main/training/pretrainingExperimentRow1564.ts";
import { admitExternalRoute, ExternalRouteRefusal, type ExternalPretrainingProvider } from "../packages/desktop/src/main/training/externalPretrainingRouteRow1564.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-pretrain-row1564-"));
after(() => rm(root, { recursive: true, force: true }));

const repository = new URL("../", import.meta.url).pathname;
const workerScript = join(repository, "packages/desktop/native/train-worker/orvlet_train.py");
const fixtureCorpus = join(repository, "tests/fixtures/pretraining-row1564/procedural-abc-cc0.abc");
const PYTHON = process.env.ORVLET_PRETRAIN_TEST_PYTHON ?? "/opt/anaconda3/bin/python3";

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const draft = (overrides: Record<string, unknown> = {}) => ({
  name: "abc tiny",
  license: { spdxId: "CC0-1.0", attribution: "Orvlet procedural fixture", source: "tests/fixtures/pretraining-row1564" },
  corpus: { mode: "auto", path: fixtureCorpus },
  ...overrides,
});

// ── Contract ──

test("the experiment draft applies bounded defaults and refuses unadmitted licenses and unknown fields", () => {
  const parsed = pretrainingExperimentDraftSchema.parse(draft());
  assert.equal(parsed.seed, 1564);
  assert.equal(parsed.tokenizer.vocabSize, 384);
  assert.equal(parsed.training.device, "gpu");
  assert.equal(parsed.domain.kind, "abc");
  assert.equal(pretrainingExperimentDraftSchema.safeParse(draft({ license: { spdxId: "Proprietary" } })).success, false);
  assert.equal(pretrainingExperimentDraftSchema.safeParse(draft({ license: undefined })).success, false, "a corpus without a license is not admitted");
  assert.equal(pretrainingExperimentDraftSchema.safeParse(draft({ extra: 1 })).success, false);
  assert.equal(pretrainingExperimentDraftSchema.safeParse(draft({ corpus: { mode: "auto", path: "relative.abc" } })).success, false);
  assert.equal(pretrainingExperimentDraftSchema.safeParse(draft({ model: { dModel: 30, heads: 4 } })).success, false);
  assert.equal(pretrainingExperimentDraftSchema.safeParse(draft({ training: { steps: 1_000_000 } })).success, false);
});

test("the request union accepts the three pretraining operations and nothing looser", () => {
  assert.equal(trainingRequestSchema.safeParse({ op: "startPretraining", experiment: draft() }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ op: "startPretraining", experiment: draft(), extra: true }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ op: "verifyPretraining", experimentId: "abc-tiny-1a2b3c" }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ op: "verifyPretraining", experimentId: "../escape" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ op: "removePretraining", experimentId: "Has Space" }).success, false);
});

// ── Attestation ──

async function writeExperiment(directory: string, mutate: (report: PretrainingReport) => void = () => {}): Promise<PretrainingReport> {
  const files: Record<string, string> = {
    "manifest.json": '{"manifest":true}',
    "tokenizer.json": '{"tokenizer":true}',
    "model/model.safetensors": "weights",
    "model/config.json": '{"config":true}',
    "splits/train.jsonl": '{"id":"a","text":"train"}\n',
    "splits/validation.jsonl": '{"id":"b","text":"valid"}\n',
  };
  const artifacts: Record<string, string> = {};
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(directory, name, ".."), { recursive: true });
    await writeFile(join(directory, name), content);
    artifacts[name] = sha256(content);
  }
  const score = { samples: 4, syntaxValid: 4, barsComplete: 1, playable: 1, syntaxValidRate: 1, playableRate: 0.25, playableInterval95: [0.04, 0.7] as [number, number], memorizedFromTrain: 0, novelPlayable: 1 };
  const report: PretrainingReport = {
    format: "orvlet.pretraining-report",
    version: 1,
    name: "abc tiny",
    status: "completed",
    createdAt: "2026-10-13T10:00:00Z",
    seed: 1564,
    license: { spdxId: "CC0-1.0", attribution: "", source: "" },
    splits: {
      train: { documents: 700, sha256: artifacts["splits/train.jsonl"]!, file: "splits/train.jsonl" },
      validation: { documents: 90, sha256: artifacts["splits/validation.jsonl"]!, file: "splits/validation.jsonl" },
    },
    tokenizer: {
      file: "tokenizer.json",
      sha256: artifacts["tokenizer.json"]!,
      vocabSize: 384,
      merges: 125,
      trainedOnSplitSha256: artifacts["splits/train.jsonl"]!,
      trainBytesPerToken: 2.4,
      validationBytesPerToken: 2.4,
      validationToTrainCompressionRatio: 1,
    },
    heldOut: {
      validationLoss: 1.7,
      validationTokens: 6000,
      validationPerplexity: 5.5,
      validationBitsPerToken: 2.45,
      validationBitsPerByte: 1.1,
      testLoss: 1.72,
      testTokens: 5800,
      baselines: { uniformLoss: 5.95, unigramLoss: 4.6, untrainedModelLoss: 6.4 },
      improvementOverUniform: 4.2,
      improvementOverUnigram: 2.9,
      improvementOverUntrained: 4.7,
    },
    reload: {
      modelSha256: artifacts["model/model.safetensors"]!,
      tokenizerSha256: artifacts["tokenizer.json"]!,
      inMemoryValidationLoss: 1.7,
      reloadedValidationLoss: 1.7,
      lossDelta: 0,
      greedyOutputsMatch: true,
      ok: true,
    },
    domain: { kind: "abc", temperature: 0.8, maxNewTokens: 320, trained: score, untrained: { ...score, playable: 0, syntaxValid: 0, barsComplete: 0, playableRate: 0, syntaxValidRate: 0, novelPlayable: 0 }, validationDocumentsPlayableRate: 1, claim: "notation only" },
    artifacts,
    rejections: [],
    warnings: [],
    notEstablished: ["Valid notation is not audio quality."],
  };
  mutate(report);
  await writeFile(join(directory, "report.json"), JSON.stringify(report));
  return report;
}

test("Main attests only what it re-hashed and refuses a changed or unsafe artifact", async () => {
  const directory = join(root, "attest", "ok");
  await writeExperiment(directory);
  const attestation = await attestPretrainingExperiment(directory, () => 123);
  assert.equal(pretrainingAttestationSchema.safeParse(attestation).success, true);
  assert.equal(attestation.artifacts["model/model.safetensors"], sha256("weights"));

  await writeFile(join(directory, "model/model.safetensors"), "weights changed");
  await assert.rejects(attestPretrainingExperiment(directory, () => 1), /does not match the digest/u);

  const unsafe = join(root, "attest", "unsafe");
  await writeExperiment(unsafe, (report) => {
    report.artifacts!["../outside.txt"] = sha256("x");
  });
  await assert.rejects(attestPretrainingExperiment(unsafe, () => 1), /unsafe artifact path/u);

  const unbound = join(root, "attest", "unbound");
  await writeExperiment(unbound, (report) => {
    delete report.artifacts!["splits/validation.jsonl"];
  });
  await assert.rejects(attestPretrainingExperiment(unbound, () => 1), /does not bind splits\/validation/u);

  const mismatch = join(root, "attest", "reload");
  await writeExperiment(mismatch, (report) => {
    report.reload!.ok = false;
  });
  await assert.rejects(attestPretrainingExperiment(mismatch, () => 1), /matching reload/u);

  const wrongTokenizer = join(root, "attest", "tokenizer-split");
  await writeExperiment(wrongTokenizer, (report) => {
    report.tokenizer!.trainedOnSplitSha256 = "f".repeat(64);
  });
  await assert.rejects(attestPretrainingExperiment(wrongTokenizer, () => 1), /not trained on the frozen training split/u);
});

test("the report contract is strict and the listing reflects attestation state", async () => {
  const listRoot = join(root, "list");
  const directory = join(listRoot, "abc-tiny-aaaaaa");
  const report = await writeExperiment(directory);
  assert.equal(pretrainingReportSchema.safeParse({ ...report, surprise: 1 }).success, false);
  assert.match(describePretrainingReport(report), /Held-out loss 1\.700/u);
  assert.match(describePretrainingReport(report), /1\/4 generated tunes are playable/u);

  let views = await listPretrainingExperiments(listRoot);
  assert.equal(views.length, 1);
  assert.equal(views[0]!.attested, false, "a report nobody attested is not shown as attested");
  await attestPretrainingExperiment(directory, () => 1);
  views = await listPretrainingExperiments(listRoot);
  assert.equal(views[0]!.attested, true);

  // Any later edit to the report invalidates the attestation.
  const text = JSON.parse(await readFile(join(directory, "report.json"), "utf8")) as PretrainingReport;
  text.warnings = ["edited later"];
  await writeFile(join(directory, "report.json"), JSON.stringify(text));
  views = await listPretrainingExperiments(listRoot);
  assert.equal(views[0]!.attested, false);
  assert.match(views[0]!.attestationProblem ?? "", /changed after it was attested/u);

  await mkdir(join(listRoot, "garbage"), { recursive: true });
  await writeFile(join(listRoot, "garbage", "report.json"), "not json");
  assert.equal((await listPretrainingExperiments(listRoot)).length, 1, "unreadable experiments are skipped, not fatal");
  await assert.rejects(readPretrainingReport(join(listRoot, "garbage")));
});

// ── Supervisor with the real worker ──

interface Harness {
  readonly supervisor: ReturnType<typeof createTrainingSupervisor>;
  readonly dataRoot: string;
  readonly home: string;
}

async function harness(name: string, externalPretrainingProviders: readonly ExternalPretrainingProvider[] = [], externalStopGraceMs?: number): Promise<Harness> {
  const base = join(root, name);
  const dataRoot = join(base, "data");
  const home = join(base, "home");
  await mkdir(home, { recursive: true });
  const supervisor = createTrainingSupervisor({
    dataRoot,
    workerScript,
    converterScript: undefined,
    engineExecutable: null,
    env: { ...process.env, HOME: home, TMPDIR: process.env.TMPDIR ?? "/tmp" },
    logger: { info: () => {}, warn: () => {} },
    models: async () => [],
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [],
    sampleAvailableMemory: async () => 50,
    externalPretrainingProviders,
    ...(externalStopGraceMs !== undefined ? { externalStopGraceMs } : {}),
  });
  const used = await supervisor.handle({ op: "usePython", path: PYTHON });
  assert.equal(used.ok, true, used.error);
  return { supervisor, dataRoot, home };
}

async function waitForJob(h: Harness, id: string, states: readonly string[], timeoutMs = 240_000): Promise<TrainingJob> {
  const started = Date.now();
  for (;;) {
    const result = await h.supervisor.handle({ op: "state" });
    const job = result.state?.jobs.find((item) => item.id === id);
    if (job && states.includes(job.state)) return job;
    if (Date.now() - started > timeoutMs) throw new Error(`job ${id} stayed ${job?.state} (${job?.step ?? ""})`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const smallDraft = (overrides: Record<string, unknown> = {}) =>
  draft({
    model: { contextLength: 64, dModel: 32, layers: 1, heads: 2, feedForward: 64 },
    training: { steps: 60, batchSize: 8, evalEvery: 30, checkpointEvery: 30, device: "cpu", warmupSteps: 5 },
    domain: { kind: "abc", samples: 8, maxNewTokens: 160 },
    tokenizer: { vocabSize: 320 },
    ...overrides,
  });

test("a real worker run through the supervisor trains, reloads, attests and then catches tampering", async () => {
  const h = await harness("real-run");
  const started = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft() as never });
  assert.equal(started.ok, true, started.error);
  const second = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ name: "other" }) as never });
  assert.match(second.error ?? "", /still running/u, "one job at a time");
  const job = await waitForJob(h, started.jobId!, ["completed", "failed"]);
  assert.equal(job.state, "completed", job.detail);
  assert.equal(job.kind, "pretrain");

  const state = (await h.supervisor.handle({ op: "state" })).state!;
  const view = state.pretraining!.find((item) => item.id === job.id);
  assert.ok(view, "the experiment is listed");
  assert.equal(view.report.status, "completed");
  assert.equal(view.attested, true);
  assert.equal(view.report.reload?.ok, true);
  assert.equal(view.report.reload?.lossDelta, 0);
  assert.ok(view.report.heldOut!.improvementOverUntrained > 0.5, "the trained model beats its untrained initialization on held-out text");
  assert.ok(view.report.heldOut!.validationLoss < view.report.heldOut!.baselines.uniformLoss);
  assert.equal(view.report.domain?.kind, "abc");
  assert.ok(view.report.training!.checkpoints.length >= 1);
  assert.match(view.report.notEstablished.join(" "), /waveform/u);
  const trainSplit = view.report.splits!.train!;
  assert.equal(view.report.tokenizer!.trainedOnSplitSha256, trainSplit.sha256, "the tokenizer was trained only on the frozen training split");
  assert.equal(sha256(await readFile(join(view.path, trainSplit.file))), trainSplit.sha256);

  const verifyJob = (await h.supervisor.handle({ op: "verifyPretraining", experimentId: view.id })).jobId!;
  assert.equal((await waitForJob(h, verifyJob, ["completed", "failed"])).state, "completed");
  const verified = (await h.supervisor.handle({ op: "state" })).state!.pretraining!.find((item) => item.id === view.id)!;
  assert.equal(verified.verification?.ok, true);
  assert.equal(verified.verification?.measurements.leakCount, 0);

  // Tampering with the frozen tokenizer is found by the verification job and shown in the view.
  const tokenizerPath = join(view.path, "tokenizer.json");
  const original = await readFile(tokenizerPath, "utf8");
  const changed = JSON.parse(original) as { merges: number[][] };
  changed.merges = changed.merges.slice(0, -1);
  await writeFile(tokenizerPath, JSON.stringify(changed));
  const failedJob = (await h.supervisor.handle({ op: "verifyPretraining", experimentId: view.id })).jobId!;
  const failed = await waitForJob(h, failedJob, ["completed", "failed"]);
  assert.equal(failed.state, "failed");
  assert.match(failed.detail ?? "", /tokenizer\.json does not match the digest/u);
  await writeFile(tokenizerPath, original);

  // A removed experiment is gone from disk and from state.
  const removed = await h.supervisor.handle({ op: "removePretraining", experimentId: view.id });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(removed.state!.pretraining!.some((item) => item.id === view.id), false);
  await assert.rejects(access(view.path));
  await h.supervisor.dispose();
});

test("leakage, insufficient data and a foreign tokenizer end the job as rejected with the reason on record", async () => {
  const h = await harness("rejections");
  const corpusText = await readFile(fixtureCorpus, "utf8");
  const tunes = corpusText.split(/\n(?=X:\d+\n)/u).filter((part) => part.startsWith("X:") || part.includes("\nX:"));
  const bare = tunes.map((tune) => tune.replace(/^%.*\n/u, "").trim()).filter(Boolean);
  const trainFile = join(root, "rej-train.abc");
  const validFile = join(root, "rej-valid.abc");
  const leaked = bare[10]!.replace(/^X:\d+/u, "X:9000").replace("T:", "T:Same ");
  await writeFile(trainFile, bare.slice(0, 500).join("\n\n") + "\n");
  await writeFile(validFile, [...bare.slice(500, 540), leaked].join("\n\n") + "\n");

  const leakage = await h.supervisor.handle({
    op: "startPretraining",
    experiment: smallDraft({ name: "leaky", corpus: { mode: "presplit", trainPath: trainFile, validationPath: validFile } }) as never,
  });
  assert.equal(leakage.ok, true, leakage.error);
  const leakJob = await waitForJob(h, leakage.jobId!, ["failed", "completed"]);
  assert.equal(leakJob.state, "failed");
  assert.match(leakJob.detail ?? "", /duplicate or nearly duplicate/u);
  let state = (await h.supervisor.handle({ op: "state" })).state!;
  const leakView = state.pretraining!.find((item) => item.id === leakJob.id)!;
  assert.equal(leakView.report.status, "rejected");
  assert.equal(leakView.report.rejections[0]!.code, "split_leakage");
  assert.equal(leakView.attested, false);
  await assert.rejects(access(join(leakView.path, "model")), "no model is produced from leaking splits");

  const tiny = join(root, "rej-tiny.abc");
  await writeFile(tiny, bare.slice(0, 20).join("\n\n") + "\n");
  const small = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ name: "too small", corpus: { mode: "auto", path: tiny } }) as never });
  const smallJob = await waitForJob(h, small.jobId!, ["failed", "completed"]);
  assert.equal(smallJob.state, "failed");
  state = (await h.supervisor.handle({ op: "state" })).state!;
  assert.equal(state.pretraining!.find((item) => item.id === smallJob.id)!.report.rejections[0]!.code, "insufficient_data");

  const missingCorpus = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ corpus: { mode: "auto", path: join(root, "nope.abc") } }) as never });
  assert.equal(missingCorpus.ok, false);
  assert.match(missingCorpus.error ?? "", /corpus file was not found/u);
  await h.supervisor.dispose();
});

// ── Explicitly selected external route, against a stub provider (no network, no real account) ──

interface StubState {
  quotes: number;
  runs: number;
  uploadedPaths: string[];
  /** SHA-256 of the bytes each handed file held when the provider read it. */
  uploadedDigests: string[];
  aborted: boolean;
  finishedWork: boolean;
  entered?: () => void;
}

/** A stub "remote" provider: it only sees the files it is handed and runs the real worker locally. */
function stubProvider(
  state: StubState,
  options: { quoteCents?: number; chargedCents?: number; fail?: boolean; afterQuote?: () => Promise<void>; hang?: "cooperative" | "ignore" } = {},
): ExternalPretrainingProvider {
  return {
    id: "stub-compute",
    label: "Stub compute",
    async quote() {
      state.quotes += 1;
      await options.afterQuote?.();
      return { cents: options.quoteCents ?? 40 };
    },
    async run({ files, request, outputDirectory, signal }) {
      state.runs += 1;
      state.uploadedPaths.push(...files.map((file) => file.path));
      for (const file of files) state.uploadedDigests.push(sha256(await readFile(file.path)));
      if (options.hang) {
        state.entered?.();
        await new Promise<void>((resolve) => {
          if (options.hang === "cooperative") signal.addEventListener("abort", () => resolve(), { once: true });
          else setTimeout(resolve, 1_500);
        });
        if (signal.aborted) state.aborted = true;
        state.finishedWork = true;
        return { chargedCents: 5 };
      }
      if (options.fail) throw new Error("stub provider is offline");
      const corpus = files.find((file) => file.role === "corpus");
      assert.ok(corpus, "the provider is given the corpus file");
      const config = {
        experimentDirectory: outputDirectory,
        name: request.name,
        license: request.license,
        corpus: { mode: "auto", path: corpus.path },
        seed: request.seed,
        tokenizer: { vocabSize: request.tokenizer.vocabSize },
        model: request.model,
        training: request.training,
        domain: request.domain,
        createdAt: "2026-10-14T00:00:00Z",
      };
      const configPath = join(outputDirectory, "..", "stub-remote.json");
      await writeFile(configPath, JSON.stringify(config));
      await new Promise<void>((resolve, reject) =>
        execFile(PYTHON, ["-E", "-s", "-B", workerScript, "pretrain", configPath], { env: { ...process.env, HOME: join(root, "stub-home") } }, (error) => (error ? reject(error) : resolve())),
      );
      return { chargedCents: options.chargedCents ?? 35 };
    },
  };
}

const externalRoute = (sha256s: string[], overrides: Record<string, unknown> = {}) => ({
  kind: "external",
  providerId: "stub-compute",
  uploadScope: { approvedFileSha256: sha256s },
  budget: { maxCents: 100, acknowledged: true },
  ...overrides,
});

test("the external route is never implied and is schema-refused without provider, upload scope or budget consent", () => {
  assert.equal(pretrainingExperimentDraftSchema.parse(draft()).route.kind, "local", "the default route is local");
  const corpusSha = "a".repeat(64);
  assert.equal(pretrainingExperimentDraftSchema.safeParse(draft({ route: externalRoute([corpusSha]) })).success, true);
  for (const bad of [
    { kind: "external" },
    externalRoute([corpusSha], { providerId: "" }),
    externalRoute([], {}),
    externalRoute([corpusSha], { budget: { maxCents: 100 } }),
    externalRoute([corpusSha], { budget: { maxCents: 100, acknowledged: false } }),
    externalRoute([corpusSha], { budget: { maxCents: 0, acknowledged: true } }),
    externalRoute([corpusSha], { extra: true }),
    { kind: "cloud" },
  ]) {
    assert.equal(pretrainingExperimentDraftSchema.safeParse(draft({ route: bad })).success, false, JSON.stringify(bad));
  }
});

test("admission refuses with no provider, an unknown provider, a wrong upload scope and an over-budget quote, before uploading", async () => {
  const state: StubState = { quotes: 0, runs: 0, uploadedPaths: [], uploadedDigests: [], aborted: false, finishedWork: false };
  const corpusSha = sha256(await readFile(fixtureCorpus));
  const request = (route: unknown) => pretrainingExperimentDraftSchema.parse(draft({ route }));
  const refusal = async (promise: Promise<unknown>, code: string) => {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof ExternalRouteRefusal, `expected a refusal (${code})`);
    assert.equal(error.code, code);
    return error;
  };
  await refusal(admitExternalRoute(request(externalRoute([corpusSha])), []), "no_provider_configured");
  await refusal(admitExternalRoute(request(externalRoute([corpusSha], { providerId: "someone-else" })), [stubProvider(state)]), "unknown_provider");
  await refusal(admitExternalRoute(request(externalRoute(["b".repeat(64)])), [stubProvider(state)]), "upload_scope_mismatch");
  await refusal(admitExternalRoute(request(externalRoute([corpusSha, "c".repeat(64)])), [stubProvider(state)]), "upload_scope_mismatch");
  await refusal(admitExternalRoute(request(externalRoute([corpusSha])), [stubProvider(state, { quoteCents: 101 })]), "over_budget");
  const link = join(root, "linked-corpus.abc");
  await import("node:fs/promises").then((fs) => fs.symlink(fixtureCorpus, link));
  const linked = pretrainingExperimentDraftSchema.parse(draft({ corpus: { mode: "auto", path: link }, route: externalRoute([corpusSha]) }));
  await refusal(admitExternalRoute(linked, [stubProvider(state)]), "upload_scope_mismatch");
  assert.equal(state.runs, 0, "no refusal ever started an upload");
  const admitted = await admitExternalRoute(request(externalRoute([corpusSha])), [stubProvider(state)]);
  assert.equal(admitted.quotedCents, 40);
  assert.deepEqual(admitted.files.map((file) => [file.role, file.sha256]), [["corpus", corpusSha]]);
});

test("a supervisor without a provider refuses an external selection and starts no job", async () => {
  const h = await harness("external-none");
  const corpusSha = sha256(await readFile(fixtureCorpus));
  const result = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ route: externalRoute([corpusSha]) }) as never });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /No external compute provider is configured/u);
  const state = (await h.supervisor.handle({ op: "state" })).state!;
  assert.equal(state.jobs.length, 0);
  await h.supervisor.dispose();
});

test("an approved external run goes through the same report validation and attestation, and records what left the Mac", async () => {
  const state: StubState = { quotes: 0, runs: 0, uploadedPaths: [], uploadedDigests: [], aborted: false, finishedWork: false };
  const h = await harness("external-run", [stubProvider(state)]);
  const corpusSha = sha256(await readFile(fixtureCorpus));

  // A local run with a provider configured never touches the provider.
  // (The default route is local; this is checked by the counters below after the external run.)
  const wrong = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ route: externalRoute(["d".repeat(64)]) }) as never });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error ?? "", /upload scope/u);
  const over = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ route: externalRoute([corpusSha], { budget: { maxCents: 10, acknowledged: true } }) }) as never });
  assert.equal(over.ok, false);
  assert.match(over.error ?? "", /above the approved 10 cent ceiling/u);
  assert.equal(state.runs, 0);

  const started = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ route: externalRoute([corpusSha]) }) as never });
  assert.equal(started.ok, true, started.error);
  const job = await waitForJob(h, started.jobId!, ["completed", "failed"]);
  assert.equal(job.state, "completed", job.detail);
  assert.equal(state.runs, 1);
  assert.equal(state.uploadedPaths.length, 1, "only the approved corpus file was handed to the provider");
  assert.notEqual(state.uploadedPaths[0], fixtureCorpus, "the provider got a verified staging copy, not the user's file");
  assert.deepEqual(state.uploadedDigests, [corpusSha], "the bytes the provider read are the approved bytes");
  await assert.rejects(readFile(state.uploadedPaths[0]!), "the staging copy is removed after the run");
  const view = (await h.supervisor.handle({ op: "state" })).state!.pretraining!.find((item) => item.id === job.id)!;
  assert.equal(view.attested, true);
  assert.equal(view.report.reload?.ok, true);
  assert.equal(view.route?.providerId, "stub-compute");
  assert.deepEqual(view.route?.uploaded.map((file) => file.sha256), [corpusSha]);
  assert.equal(view.route?.quotedCents, 40);
  assert.equal(view.route?.budgetMaxCents, 100);

  // A local run next to it does not use the provider and has no route record.
  const local = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ name: "local again" }) as never });
  const localJob = await waitForJob(h, local.jobId!, ["completed", "failed"]);
  assert.equal(localJob.state, "completed", localJob.detail);
  assert.equal(state.runs, 1, "a local route never calls the provider");
  assert.equal(state.quotes, 2, "only the over-budget attempt and the admitted run were quoted; the wrong-scope attempt and the local run never reached the provider");
  const localView = (await h.supervisor.handle({ op: "state" })).state!.pretraining!.find((item) => item.id === localJob.id)!;
  assert.equal(localView.route, undefined);
  await h.supervisor.dispose();
});

test("an external provider failure or a charge above the ceiling ends the job as failed and keeps no attested result", async () => {
  const corpusSha = sha256(await readFile(fixtureCorpus));
  for (const [name, options, pattern] of [
    ["external-fail", { fail: true }, /Stub compute failed: stub provider is offline/u],
    ["external-overcharge", { chargedCents: 500 }, /reported a charge of 500 cents, above the approved 100 cent ceiling/u],
  ] as const) {
    const state: StubState = { quotes: 0, runs: 0, uploadedPaths: [], uploadedDigests: [], aborted: false, finishedWork: false };
    const h = await harness(name, [stubProvider(state, options)]);
    const started = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ route: externalRoute([corpusSha]) }) as never });
    assert.equal(started.ok, true, started.error);
    const job = await waitForJob(h, started.jobId!, ["completed", "failed"]);
    assert.equal(job.state, "failed");
    assert.match(job.detail ?? "", pattern);
    const listed = (await h.supervisor.handle({ op: "state" })).state!.pretraining!;
    assert.equal(listed.some((item) => item.attested), false);
    await h.supervisor.dispose();
  }
});

test("a file changed after upload approval is refused before the provider runs and nothing is sent", async () => {
  const dir = join(root, "external-stale");
  await mkdir(dir, { recursive: true });
  const corpus = join(dir, "corpus.abc");
  await copyFile(fixtureCorpus, corpus);
  const approved = sha256(await readFile(corpus));
  const state: StubState = { quotes: 0, runs: 0, uploadedPaths: [], uploadedDigests: [], aborted: false, finishedWork: false };
  // The file is rewritten after admission hashed it and the user approved that digest.
  const h = await harness("external-stale-run", [stubProvider(state, { afterQuote: () => appendFile(corpus, "X:999\nT:changed after approval\nK:C\nCDEF|\n") })]);
  const started = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ corpus: { mode: "auto", path: corpus }, route: externalRoute([approved]) }) as never });
  assert.equal(started.ok, true, started.error);
  const job = await waitForJob(h, started.jobId!, ["completed", "failed"]);
  assert.equal(job.state, "failed");
  assert.match(job.detail ?? "", /changed after its upload was approved, so nothing was uploaded/u);
  assert.equal(state.runs, 0, "the provider never ran");
  assert.deepEqual(state.uploadedDigests, []);
  assert.equal((await h.supervisor.handle({ op: "state" })).state!.pretraining!.some((item) => item.attested), false);
  await h.supervisor.dispose();
});

test("an unchanged file is handed over as a copy whose digest is the approved digest even if the original changes during the run", async () => {
  const dir = join(root, "external-swap");
  await mkdir(dir, { recursive: true });
  const corpus = join(dir, "corpus.abc");
  await copyFile(fixtureCorpus, corpus);
  const approved = sha256(await readFile(corpus));
  const state: StubState = { quotes: 0, runs: 0, uploadedPaths: [], uploadedDigests: [], aborted: false, finishedWork: false };
  state.entered = () => void appendFile(corpus, "late edit\n");
  const h = await harness("external-swap-run", [stubProvider(state, { hang: "ignore" })]);
  const started = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ corpus: { mode: "auto", path: corpus }, route: externalRoute([approved]) }) as never });
  assert.equal(started.ok, true, started.error);
  await waitForJob(h, started.jobId!, ["completed", "failed"]);
  assert.deepEqual(state.uploadedDigests, [approved]);
  await h.supervisor.dispose();
});

test("stop on a running external job signals the provider, ends the job as stopped and discards any result", async () => {
  const corpusSha = sha256(await readFile(fixtureCorpus));
  const state: StubState = { quotes: 0, runs: 0, uploadedPaths: [], uploadedDigests: [], aborted: false, finishedWork: false };
  const entered = new Promise<void>((resolve) => (state.entered = resolve));
  const h = await harness("external-stop", [stubProvider(state, { hang: "cooperative" })]);
  const started = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ route: externalRoute([corpusSha]) }) as never });
  assert.equal(started.ok, true, started.error);
  await entered;
  assert.equal((await waitForJob(h, started.jobId!, ["running"])).state, "running");
  const stopped = await h.supervisor.handle({ op: "stop", jobId: started.jobId! });
  assert.equal(stopped.ok, true);
  const job = await waitForJob(h, started.jobId!, ["stopped", "completed", "failed"], 20_000);
  assert.equal(job.state, "stopped");
  assert.equal(state.aborted, true, "the provider received the abort signal");
  const view = (await h.supervisor.handle({ op: "state" })).state!.pretraining!;
  assert.equal(view.length, 0, "no experiment is kept from a stopped external run");
  // The single process slot is free again.
  assert.equal((await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ name: "after stop" }) as never })).ok, true);
  await h.supervisor.dispose();
});

test("a provider that ignores the abort signal cannot keep the job running past the grace period or leak a result", async () => {
  const corpusSha = sha256(await readFile(fixtureCorpus));
  const state: StubState = { quotes: 0, runs: 0, uploadedPaths: [], uploadedDigests: [], aborted: false, finishedWork: false };
  const entered = new Promise<void>((resolve) => (state.entered = resolve));
  const h = await harness("external-stop-ignored", [stubProvider(state, { hang: "ignore" })], 200);
  const started = await h.supervisor.handle({ op: "startPretraining", experiment: smallDraft({ route: externalRoute([corpusSha]) }) as never });
  await entered;
  await h.supervisor.handle({ op: "stop", jobId: started.jobId! });
  const job = await waitForJob(h, started.jobId!, ["stopped", "completed", "failed"], 10_000);
  assert.equal(job.state, "stopped");
  await new Promise((resolve) => setTimeout(resolve, 1_800));
  assert.equal(state.finishedWork, true, "the stubborn provider finished later");
  assert.equal((await h.supervisor.handle({ op: "state" })).state!.pretraining!.length, 0, "its late result was not adopted");
  assert.equal((await h.supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === started.jobId)?.state, "stopped");
  await h.supervisor.dispose();
});

test("planPretrainingUpload lists exactly what would leave the Mac and its quote, without creating a job or reading for upload", async () => {
  const state: StubState = { quotes: 0, runs: 0, uploadedPaths: [], uploadedDigests: [], aborted: false, finishedWork: false };
  const none = await harness("external-plan-none");
  assert.deepEqual((await none.supervisor.handle({ op: "state" })).state!.externalPretrainingProviders, []);
  const refused = await none.supervisor.handle({ op: "planPretrainingUpload", providerId: "stub-compute", experiment: smallDraft() as never });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /No external compute provider is configured/u);
  await none.supervisor.dispose();

  const h = await harness("external-plan", [stubProvider(state, { quoteCents: 55 })]);
  assert.deepEqual((await h.supervisor.handle({ op: "state" })).state!.externalPretrainingProviders, [{ id: "stub-compute", label: "Stub compute" }]);
  const planned = await h.supervisor.handle({ op: "planPretrainingUpload", providerId: "stub-compute", experiment: smallDraft() as never });
  assert.equal(planned.ok, true, planned.error);
  assert.equal(planned.uploadPlan?.quoteCents, 55);
  assert.deepEqual(planned.uploadPlan?.files, [{ role: "corpus", name: "procedural-abc-cc0.abc", sha256: sha256(await readFile(fixtureCorpus)), bytes: (await readFile(fixtureCorpus)).length }]);
  assert.equal(state.runs, 0);
  assert.equal((await h.supervisor.handle({ op: "state" })).state!.jobs.length, 0, "no job was created");
  const unknown = await h.supervisor.handle({ op: "planPretrainingUpload", providerId: "nobody", experiment: smallDraft() as never });
  assert.match(unknown.error ?? "", /not one of the configured providers/u);
  await h.supervisor.dispose();
});
