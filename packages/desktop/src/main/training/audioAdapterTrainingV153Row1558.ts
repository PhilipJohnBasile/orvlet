import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  admitAudioTrainingManifest,
  audioTrainingManifestSchema,
  audioTrainingProvenanceSchema,
  AUDIO_TRAINING_PROVENANCE_SCHEMA,
  AUDIO_TRAINING_SCHEMA_VERSION,
  type AudioClip,
  type AudioTrainingManifest,
  type AudioTrainingProvenance,
  type AudioTrainingRejection,
  type AudioTrainingRouteId,
  buildAudioTrainingConsent,
  compareWerPaired,
  type AudioClipErrorCounts,
} from "@orvlet/shared/train-and-export";
import { resolveAudioModelIdentity } from "./audioModelIdentityV153Row1558.js";
import { admitGemma4AudioLoraGate } from "./gemma4TrainingRecipeGate.js";
import { startTrainingProcess, trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";
import type { Gemma4AudioLoraInput } from "@orvlet/shared/train-and-export/gemma4-studio-recipes";

/**
 * Audio adapter training for the qualified local route (row 1558). Main owns admission, evidence
 * hashing and the provenance record; the Python worker only trains, fuses and decodes. Every
 * measurement runs in a fresh worker process that reloads the artifact from disk.
 */

export interface AudioAdapterTrainingRequest {
  readonly manifestPath: string;
  readonly routeId: AudioTrainingRouteId;
  readonly modelDirectory: string;
  readonly python: string;
  readonly workerPath: string;
  readonly outputDir: string;
  readonly hyperparameters?: { readonly rank?: number; readonly alpha?: number; readonly epochs?: number; readonly batchSize?: number; readonly learningRate?: number; readonly seed?: number };
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly start?: StartTrainingProcess;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
  /** Optional Gemma 4 Audio LoRA recipe gate (row #3414: mandatory bfloat16, 16 kHz mono, <= 30 s chunking, stem match). */
  readonly gemma4Audio?: Gemma4AudioLoraInput;
}

export type AudioAdapterTrainingResult =
  | { readonly status: "rejected"; readonly rejections: readonly AudioTrainingRejection[]; readonly stage: "manifest" | "admission" | "audio-evidence" }
  | { readonly status: "failed"; readonly stage: string; readonly message: string }
  | { readonly status: "completed"; readonly provenance: AudioTrainingProvenance; readonly provenancePath: string; readonly outputDir: string };

const sha256Text = (value: string) => createHash("sha256").update(value).digest("hex");

export async function sha256File(path: string): Promise<string> {
  // Only regular files are hashed: a named pipe or device would block the read forever and ignore cancellation.
  const info = await stat(path);
  if (!info.isFile()) throw new Error("not a regular file");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function hashModelEvidence(modelDir: string): Promise<{ weightsSha256: string; tokenizerSha256: string }> {
  const names = (await readdir(modelDir)).filter((name) => name.endsWith(".safetensors")).sort();
  if (names.length === 0) throw new Error("The model folder has no .safetensors weights.");
  const parts: string[] = [];
  for (const name of names) parts.push(`${name}:${await sha256File(join(modelDir, name))}`);
  return { weightsSha256: names.length === 1 ? parts[0]!.split(":")[1]! : sha256Text(parts.join("\n")), tokenizerSha256: await sha256File(join(modelDir, "tokenizer.json")) };
}

function transformTranscript(manifest: AudioTrainingManifest, clip: AudioClip): string {
  const text = (clip.transcript ?? "").trim();
  return manifest.transcriptNormalization === "lowercase" ? text.toLowerCase() : text;
}

interface WorkerOutcome {
  readonly ok: boolean;
  readonly error?: string;
  readonly report: Record<string, unknown>;
}

export async function runAudioAdapterTraining(request: AudioAdapterTrainingRequest): Promise<AudioAdapterTrainingResult> {
  const now = request.now ?? (() => new Date());
  const start = request.start ?? startTrainingProcess;
  const timeoutMs = request.timeoutMs ?? 15 * 60_000;
  const aborted = (): AudioAdapterTrainingResult => ({ status: "failed", stage: "aborted", message: "The run was cancelled before it finished; no provenance was written." });
  if (request.signal?.aborted) return aborted();
  if (request.gemma4Audio) {
    const audioGate = admitGemma4AudioLoraGate(request.gemma4Audio);
    if (!audioGate.ok) {
      return {
        status: "rejected",
        stage: "admission",
        rejections: [{ code: "audio-evidence-failed", message: `${audioGate.code}: ${audioGate.reason}` }],
      };
    }
  }

  let manifestText: string;
  let manifest: AudioTrainingManifest;
  try {
    manifestText = await readFile(request.manifestPath, "utf8");
    manifest = audioTrainingManifestSchema.parse(JSON.parse(manifestText));
  } catch (error) {
    return { status: "rejected", stage: "manifest", rejections: [{ code: "manifest-invalid", message: `The manifest is unreadable or invalid: ${(error as Error).message}`.slice(0, 500) }] };
  }
  const admission = admitAudioTrainingManifest(manifest, request.routeId);
  if (!admission.admitted) return { status: "rejected", stage: "admission", rejections: admission.rejections };
  const featureIdentity = admission.route.featureIdentity;
  if (!featureIdentity) return { status: "failed", stage: "route", message: "The admitted route has no feature identity." };

  // The model folder must exist and hold real weights before any audio is touched.
  try {
    const modelInfo = await stat(request.modelDirectory);
    if (!modelInfo.isDirectory()) throw new Error("not a folder");
    await hashModelEvidence(request.modelDirectory);
  } catch (error) {
    return { status: "failed", stage: "model", message: `The model folder ${request.modelDirectory} is not usable: ${(error as Error).message}`.slice(0, 500) };
  }

  // Audio evidence: every referenced file must resolve (symlinks included) to a regular path inside the
  // manifest folder, match its digest, and really have the container, rate and channels it declares.
  const root = await realpath(resolve(request.manifestPath, ".."));
  const audioPaths = new Map<string, string>();
  const audioDigests = new Map<string, string>();
  const evidenceRejections: AudioTrainingRejection[] = [];
  for (const clip of manifest.clips) {
    try {
      const absolute = await realpath(resolve(root, clip.file));
      if (!absolute.startsWith(root + sep)) {
        evidenceRejections.push({ code: "audio-evidence-failed", clipId: clip.id, message: "The audio file resolves outside the manifest folder." });
        continue;
      }
      const digest = await sha256File(absolute);
      if (digest !== clip.sha256) throw new Error("digest differs");
      audioPaths.set(clip.id, absolute);
      audioDigests.set(clip.id, digest);
    } catch (error) {
      evidenceRejections.push({ code: "audio-evidence-failed", clipId: clip.id, message: `Audio file ${clip.file} failed verification: ${(error as Error).message}` });
    }
  }
  if (evidenceRejections.length > 0) return { status: "rejected", stage: "audio-evidence", rejections: evidenceRejections };

  // Inspect the real audio headers in the worker and compare with the manifest and the route.
  if (request.signal?.aborted) return aborted();
  const inspectDir = await mkdtemp(join(tmpdir(), "orvlet-audio-inspect-"));
  try {
    const listPath = join(inspectDir, "clips.jsonl");
    await writeFile(listPath, `${manifest.clips.map((clip) => JSON.stringify({ id: clip.id, audio: audioPaths.get(clip.id) })).join("\n")}\n`, { mode: 0o600 });
    const reportPath = join(inspectDir, "inspect.json");
    const child = start({
      command: request.python,
      args: ["-I", request.workerPath, "inspect-audio", "--split", listPath, "--report", reportPath],
      env: trainingChildEnvironment(request.env ?? process.env, { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }),
      logFile: join(inspectDir, "worker.log"),
      onLine: () => undefined,
    });
    const timer = setTimeout(() => void child.stop({ graceMs: 1_000, killMs: 1_000 }), timeoutMs);
    const onAbort = () => void child.stop({ graceMs: 1_000, killMs: 1_000 });
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const exit = await child.exited;
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", onAbort);
    if (request.signal?.aborted) return aborted();
    let inspected: Record<string, { container: string; sampleRateHz: number; channels: number }>;
    let undecodable: Record<string, string>;
    try {
      const report = JSON.parse(await readFile(reportPath, "utf8")) as { ok?: boolean; error?: string; clips?: typeof inspected; errors?: Record<string, string> };
      if (exit.code !== 0 || report.ok !== true || !report.clips) throw new Error(String(report.error ?? `worker exited ${exit.code ?? exit.signal}`));
      inspected = report.clips;
      undecodable = report.errors ?? {};
    } catch (error) {
      return { status: "failed", stage: "audio-inspection", message: `Audio inspection failed: ${(error as Error).message}`.slice(0, 500) };
    }
    const mismatches: AudioTrainingRejection[] = [];
    for (const clip of manifest.clips) {
      const problem = undecodable[clip.id];
      if (problem !== undefined) {
        mismatches.push({ code: "undecodable-audio", clipId: clip.id, message: `Audio file ${clip.file} cannot be used: ${String(problem).slice(0, 300)}` });
        continue;
      }
      const actual = inspected[clip.id];
      if (!actual) {
        mismatches.push({ code: "audio-evidence-failed", clipId: clip.id, message: "The worker could not read this audio file." });
        continue;
      }
      if (actual.container !== clip.container) {
        mismatches.push({ code: "unsupported-container", clipId: clip.id, message: `The manifest says ${clip.container}, the file is ${actual.container}.` });
      }
      if (actual.sampleRateHz !== clip.sampleRateHz || actual.sampleRateHz !== featureIdentity.sampleRateHz) {
        mismatches.push({ code: "incompatible-codec", clipId: clip.id, message: `The file is ${actual.sampleRateHz} Hz (manifest ${clip.sampleRateHz} Hz, route ${featureIdentity.sampleRateHz} Hz); it is never resampled silently.` });
      }
      if (actual.channels !== clip.channels || actual.channels !== featureIdentity.channels) {
        mismatches.push({ code: "incompatible-codec", clipId: clip.id, message: `The file has ${actual.channels} channel(s) (manifest ${clip.channels}, route ${featureIdentity.channels}); it is never downmixed silently.` });
      }
    }
    if (mismatches.length > 0) return { status: "rejected", stage: "audio-evidence", rejections: mismatches };
  } finally {
    await rm(inspectDir, { recursive: true, force: true });
  }

  const outputDir = resolve(request.outputDir);
  try {
    const existing = await readdir(outputDir).catch(() => [] as string[]);
    if (existing.length > 0) return { status: "failed", stage: "output", message: "The output folder must be empty." };
  } catch {
    // handled below by mkdir
  }
  const work = join(outputDir, "work");
  const reports = join(outputDir, "reports");
  const adapterDir = join(outputDir, "adapter");
  const fusedDir = join(outputDir, "fused");
  await mkdir(work, { recursive: true });
  await mkdir(reports, { recursive: true });

  const writeSplit = async (split: "train" | "test") => {
    const rows = manifest.clips
      .filter((clip) => clip.split === split)
      .map((clip) => JSON.stringify({ id: clip.id, audio: audioPaths.get(clip.id), text: transformTranscript(manifest, clip) }));
    const path = join(work, `${split}.jsonl`);
    await writeFile(path, `${rows.join("\n")}\n`, { mode: 0o600 });
    return path;
  };
  const trainFile = await writeSplit("train");
  const testFile = await writeSplit("test");

  const modelBefore = await hashModelEvidence(request.modelDirectory);
  const identityBefore = await resolveAudioModelIdentity(request.modelDirectory);
  const splitBefore = { train: await sha256File(trainFile), test: await sha256File(testFile) };

  const runWorker = async (stage: string, args: readonly string[], reportName: string): Promise<WorkerOutcome> => {
    if (request.signal?.aborted) return { ok: false, error: `${stage}: cancelled`, report: {} };
    const reportPath = join(reports, `${reportName}.json`);
    const lines: string[] = [];
    const child = start({
      command: request.python,
      args: ["-I", request.workerPath, ...args, "--report", reportPath],
      env: trainingChildEnvironment(request.env ?? process.env, { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }),
      logFile: join(outputDir, "worker.log"),
      onLine: (line) => lines.push(line),
    });
    const timer = setTimeout(() => void child.stop({ graceMs: 1_000, killMs: 1_000 }), timeoutMs);
    const onAbort = () => void child.stop({ graceMs: 1_000, killMs: 1_000 });
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const exit = await child.exited;
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", onAbort);
    if (exit.spawnError) return { ok: false, error: `${stage}: could not start the worker: ${exit.spawnError}`, report: {} };
    try {
      const report = JSON.parse(await readFile(reportPath, "utf8")) as Record<string, unknown>;
      if (exit.code === 0 && report.ok === true) return { ok: true, report };
      return { ok: false, error: `${stage}: ${String(report.error ?? `worker exited ${exit.code ?? exit.signal}`)}`.slice(0, 500), report };
    } catch {
      const tail = lines.at(-1)?.slice(0, 300) ?? "";
      return { ok: false, error: `${stage}: worker exited ${exit.code ?? exit.signal} without a report. ${tail}`.trim(), report: {} };
    }
  };

  const model = ["--model", request.modelDirectory];
  const hyper = request.hyperparameters ?? {};
  const hyperArgs: string[] = [];
  const pushHyper = (flag: string, value: number | undefined) => value !== undefined && hyperArgs.push(flag, String(value));
  pushHyper("--rank", hyper.rank);
  pushHyper("--alpha", hyper.alpha);
  pushHyper("--epochs", hyper.epochs);
  pushHyper("--batch-size", hyper.batchSize);
  pushHyper("--learning-rate", hyper.learningRate);
  pushHyper("--seed", hyper.seed);

  const base = await runWorker("base evaluation", ["evaluate", ...model, "--split", testFile], "evaluate-base");
  if (!base.ok) return { status: "failed", stage: "base-evaluation", message: base.error! };
  const trained = await runWorker("training", ["train", ...model, "--train", trainFile, "--out", adapterDir, ...hyperArgs], "train");
  if (!trained.ok) return { status: "failed", stage: "training", message: trained.error! };
  const adapterEval = await runWorker("adapter reload evaluation", ["evaluate", ...model, "--split", testFile, "--adapter", adapterDir], "evaluate-adapter");
  if (!adapterEval.ok) return { status: "failed", stage: "adapter-reload", message: adapterEval.error! };
  const fuse = await runWorker("fuse", ["fuse", ...model, "--adapter", adapterDir, "--out", fusedDir], "fuse");
  if (!fuse.ok) return { status: "failed", stage: "fuse", message: fuse.error! };
  const fusedEval = await runWorker("fused reload evaluation", ["evaluate", "--model", fusedDir, "--split", testFile], "evaluate-fused");
  if (!fusedEval.ok) return { status: "failed", stage: "fused-reload", message: fusedEval.error! };

  // Evidence must be unchanged and the artifacts on disk must be the ones the worker reported.
  const modelAfter = await hashModelEvidence(request.modelDirectory);
  const identityAfter = await resolveAudioModelIdentity(request.modelDirectory);
  for (const clip of manifest.clips) {
    if ((await sha256File(audioPaths.get(clip.id)!)) !== audioDigests.get(clip.id)) {
      return { status: "failed", stage: "evidence-changed", message: `Audio file ${clip.file} changed during training; no provenance was written.` };
    }
  }
  if (request.signal?.aborted) return aborted();
  const splitAfter = { train: await sha256File(trainFile), test: await sha256File(testFile) };
  if (JSON.stringify(identityAfter) !== JSON.stringify(identityBefore) || JSON.stringify(modelAfter) !== JSON.stringify(modelBefore) || JSON.stringify(splitAfter) !== JSON.stringify(splitBefore)) {
    return { status: "failed", stage: "evidence-changed", message: "Model or split evidence changed during training; no provenance was written." };
  }
  const adapterSha256 = await sha256File(join(adapterDir, "adapters.safetensors"));
  const configSha256 = await sha256File(join(adapterDir, "adapter_config.json"));
  const fusedSha256 = await sha256File(join(fusedDir, "model.safetensors"));
  if (adapterSha256 !== trained.report.adapterSha256 || fusedSha256 !== fuse.report.fusedSha256) {
    return { status: "failed", stage: "artifact-mismatch", message: "An artifact on disk differs from the one the worker reported." };
  }

  const measurement = (outcome: WorkerOutcome) => {
    const evaluation = outcome.report.evaluation as Record<string, unknown>;
    return {
      clips: evaluation.clips as number,
      referenceWords: evaluation.referenceWords as number,
      normalizedWer: evaluation.normalizedWer as number | null,
      exactWer: evaluation.exactWer as number | null,
    };
  };
  const splitSummary = (split: "train" | "validation" | "test") => {
    const clips = manifest.clips.filter((clip) => clip.split === split);
    return {
      clips: clips.length,
      speakerIds: [...new Set(clips.map((clip) => clip.speakerId))].sort(),
      sessionIds: [...new Set(clips.map((clip) => clip.sessionId))].sort(),
      licenses: [...new Set(clips.map((clip) => clip.rights.license))].sort(),
      clipDigestsSha256: sha256Text(clips.map((clip) => `${clip.id}:${clip.sha256}`).sort().join("\n")),
    };
  };
  const trainConfig = trained.report.config as { rank: number; seed: number };
  const speakersOf = (split: "train" | "test") => new Set(manifest.clips.filter((clip) => clip.split === split).map((clip) => clip.speakerId));
  const sessionsOf = (split: "train" | "test") => new Set(manifest.clips.filter((clip) => clip.split === split).map((clip) => clip.sessionId));
  const disjoint = (a: Set<string>, b: Set<string>) => [...a].every((value) => !b.has(value));
  const heldOutEvidence = {
    speakerDisjoint: disjoint(speakersOf("train"), speakersOf("test")),
    sessionDisjoint: disjoint(sessionsOf("train"), sessionsOf("test")),
    trainSpeakers: speakersOf("train").size,
    testSpeakers: speakersOf("test").size,
  };
  let consent;
  try {
    consent = buildAudioTrainingConsent(manifest, sha256Text);
  } catch (error) {
    return { status: "failed", stage: "consent", message: `Voice consent could not be bound to the artifact: ${(error as Error).message}`.slice(0, 500) };
  }
  const clipCounts = (outcome: WorkerOutcome, key: "normalized" | "exact"): AudioClipErrorCounts[] => {
    const detail = ((outcome.report.evaluation as { hypotheses?: Array<Record<string, unknown>> }).hypotheses ?? []).map((item) => ({
      id: String(item.id),
      referenceWords: Number(item[key === "normalized" ? "referenceWords" : "exactReferenceWords"]),
      errors: Number(item[key === "normalized" ? "normalizedErrors" : "exactErrors"]),
    }));
    if (detail.some((item) => !Number.isFinite(item.referenceWords) || !Number.isFinite(item.errors))) throw new Error("The worker did not report per-clip error counts.");
    return detail;
  };
  let comparison;
  try {
    comparison = {
      normalized: compareWerPaired(clipCounts(base, "normalized"), clipCounts(adapterEval, "normalized")),
      exact: compareWerPaired(clipCounts(base, "exact"), clipCounts(adapterEval, "exact")),
    };
  } catch (error) {
    return { status: "failed", stage: "comparison", message: `The held-out comparison could not be computed: ${(error as Error).message}`.slice(0, 500) };
  }
  const limits = [
    heldOutEvidence.speakerDisjoint
      ? `No source speaker appears in both training (${heldOutEvidence.trainSpeakers}) and test (${heldOutEvidence.testSpeakers}); the test split is speaker-disjoint.`
      : `Held-out policy is ${manifest.heldOutPolicy}; ${heldOutEvidence.trainSpeakers === 1 && heldOutEvidence.testSpeakers === 1 ? "the corpus has one source speaker, so speaker generalization is not measured." : "training and test share at least one source speaker."}`,
    comparison.normalized.significantImprovement
      ? "The normalized WER change from the adapter is outside the 95% paired-bootstrap interval around zero."
      : "The normalized WER change from the adapter is not significant: its 95% paired-bootstrap interval includes zero.",
    "Word error rate is measured with greedy decoding on a small held-out split; it is not a general quality score.",
    "The fused model is float16; its reloaded score is recorded separately from the adapter's.",
  ];
  const provenance = audioTrainingProvenanceSchema.parse({
    schema: AUDIO_TRAINING_PROVENANCE_SCHEMA,
    version: AUDIO_TRAINING_SCHEMA_VERSION,
    createdAt: now().toISOString(),
    route: request.routeId,
    locality: admission.route.locality,
    artifactLocality: admission.artifactLocality,
    task: manifest.task,
    corpus: { name: manifest.corpus.name, revision: manifest.corpus.revision, manifestSha256: sha256Text(manifestText) },
    heldOutPolicy: manifest.heldOutPolicy,
    transcriptNormalization: manifest.transcriptNormalization,
    featureIdentity,
    splits: { train: splitSummary("train"), validation: splitSummary("validation"), test: splitSummary("test") },
    heldOutEvidence,
    consent,
    model: { ...identityAfter, ...modelAfter },
    adapter: { sha256: adapterSha256, configSha256, rank: trainConfig.rank, steps: trained.report.steps as number, seed: trainConfig.seed },
    fused: { sha256: fusedSha256 },
    measurements: { base: measurement(base), adapterReloaded: measurement(adapterEval), fusedReloaded: measurement(fusedEval) },
    comparison,
    limits,
  });
  const provenancePath = join(outputDir, "provenance.json");
  await writeFile(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, { mode: 0o600 });
  return { status: "completed", provenance, provenancePath, outputDir };
}
