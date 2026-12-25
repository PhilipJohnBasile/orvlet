import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  admitAudioTrainingManifest,
  audioTrainingProvenanceSchema,
  buildAudioTrainingConsent,
  wordErrorCounts,
  type AudioTrainingManifest,
} from "../packages/shared/src/train-and-export/audioTrainingV153Row1558.ts";
import { compareWerPaired } from "../packages/shared/src/train-and-export/audioTrainingEvidenceV153Row1558.ts";
import { runAudioAdapterTraining } from "../packages/desktop/src/main/training/audioAdapterTrainingV153Row1558.ts";
import type { StartTrainingProcess } from "../packages/desktop/src/main/training/trainingProcess.ts";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function clip(id: string, split: "train" | "test", overrides: Record<string, unknown> = {}) {
  return {
    id,
    file: `audio/${id}.wav`,
    sha256: sha(id),
    container: "wav",
    sampleRateHz: 16_000,
    channels: 1,
    durationSec: 2,
    transcript: `words of ${id}`,
    speakerId: split === "train" ? "spk-a" : "spk-b",
    sessionId: split === "train" ? "take-1" : "take-2",
    split,
    rights: { license: "CC-BY-4.0", rightsHolder: "Fixture owner", voiceConsent: "not-a-voice-clone" },
    ...overrides,
  };
}

function manifest(overrides: Partial<AudioTrainingManifest> = {}, clips = [clip("t1", "train"), clip("t2", "train"), clip("h1", "test")]): AudioTrainingManifest {
  return {
    schema: "orvlet.audio-training-manifest",
    version: 1,
    corpus: { name: "fixture", revision: "r1" },
    task: "speech-recognition",
    transcriptNormalization: "lowercase",
    heldOutPolicy: "speaker-disjoint",
    clips,
    ...overrides,
  } as AudioTrainingManifest;
}

const codes = (m: AudioTrainingManifest, route: Parameters<typeof admitAudioTrainingManifest>[1] = "local-mlx-whisper-lora") =>
  admitAudioTrainingManifest(m, route).rejections.map((rejection) => rejection.code);

test("a licensed, disjoint, 16 kHz recognition corpus is admitted as a local-weights route", () => {
  const admission = admitAudioTrainingManifest(manifest(), "local-mlx-whisper-lora");
  assert.equal(admission.admitted, true);
  assert.equal(admission.artifactLocality, "local-weights");
  assert.equal(admission.route.featureIdentity?.id, "whisper-log-mel-80@16000");
});

test("incompatible sample rate and unreadable containers are rejected, never resampled silently", () => {
  const m = manifest({}, [clip("t1", "train", { sampleRateHz: 44_100 }), clip("t2", "train", { container: "aac" }), clip("h1", "test")]);
  const rejections = admitAudioTrainingManifest(m, "local-mlx-whisper-lora").rejections;
  assert.ok(rejections.some((r) => r.code === "incompatible-codec" && r.clipId === "t1"));
  assert.ok(rejections.some((r) => r.code === "unsupported-container" && r.clipId === "t2"));
});

test("missing transcripts and owner-contract clips without a reference are rejected", () => {
  const m = manifest({}, [
    clip("t1", "train", { transcript: " " }),
    clip("t2", "train", { rights: { license: "owner-contract", rightsHolder: "Studio", voiceConsent: "not-a-voice-clone" } }),
    clip("h1", "test"),
  ]);
  const found = codes(m);
  assert.ok(found.includes("missing-transcript"));
  assert.ok(found.includes("missing-rights"));
});

test("voice synthesis needs recorded speaker consent and a qualified route", () => {
  const m = manifest({ task: "speech-synthesis" });
  const found = codes(m, "local-speech-synthesis-adapter");
  assert.ok(found.includes("voice-consent-missing"));
  assert.ok(found.includes("route-unsupported"));
  assert.equal(admitAudioTrainingManifest(m, "local-speech-synthesis-adapter").admitted, false);
});

test("a recognition manifest cannot be sent to a music route", () => {
  assert.ok(codes(manifest(), "local-music-generation-adapter").includes("task-route-mismatch"));
});

test("held-out leakage by audio bytes, transcript, speaker or session is rejected", () => {
  const train = clip("t1", "train");
  const bytes = manifest({}, [train, clip("h1", "test", { sha256: train.sha256 })]);
  assert.ok(codes(bytes).includes("split-leakage"));
  const text = manifest({}, [train, clip("h1", "test", { transcript: "WORDS of t1!" })]);
  assert.ok(codes(text).includes("split-leakage"));
  const speaker = manifest({}, [train, clip("h1", "test", { speakerId: "spk-a" })]);
  assert.ok(codes(speaker).includes("split-leakage"));
  const session = manifest({ heldOutPolicy: "session-disjoint" }, [train, clip("h1", "test", { sessionId: "take-1" })]);
  assert.ok(codes(session).includes("split-leakage"));
  const empty = manifest({}, [train]);
  assert.ok(codes(empty).includes("empty-heldout-split"));
});

test("a hosted fine-tune stays hosted-only and is never presented as local weights", () => {
  const admission = admitAudioTrainingManifest(manifest({ task: "voice-cloning" }), "external-hosted-voice-fine-tune");
  assert.equal(admission.admitted, false);
  assert.equal(admission.artifactLocality, "hosted-only");
  assert.equal(admission.route.exportsLocalWeights, false);
});

test("word error counts match a hand-computed example", () => {
  assert.deepEqual(wordErrorCounts("the cat sat", "The cat sat down.", true), { errors: 1, words: 3 });
  assert.deepEqual(wordErrorCounts("the cat sat", "The cat sat", false), { errors: 1, words: 3 });
});

async function corpus() {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1558-"));
  await mkdir(join(root, "audio"));
  const model = join(root, "model");
  await mkdir(model);
  await writeFile(join(model, "model.safetensors"), "weights");
  await writeFile(join(model, "tokenizer.json"), "{}");
  const clips = [];
  for (const [id, split] of [["t1", "train"], ["t2", "train"], ["h1", "test"]] as const) {
    const bytes = Buffer.from(`audio-${id}`);
    await writeFile(join(root, "audio", `${id}.wav`), bytes);
    clips.push(clip(id, split, { sha256: sha(bytes) }));
  }
  const manifestPath = join(root, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest({}, clips)));
  return { root, model, manifestPath };
}

/** A scripted worker: writes the report and artifacts the real worker would, no model involved. */
function fakeWorker(options: { readonly mutateModelDuringTrain?: string; readonly mutateAudioDuringTrain?: string; readonly actualAudio?: Record<string, unknown>; readonly undecodable?: Record<string, string> } = {}): { start: StartTrainingProcess; calls: string[] } {
  const calls: string[] = [];
  const start: StartTrainingProcess = ({ args }) => {
    const [, , command, ...rest] = args;
    const value = (flag: string) => rest[rest.indexOf(flag) + 1]!;
    calls.push(command!);
    const evaluation = (wer: number) => ({
      ok: true,
      evaluation: {
        clips: 1,
        referenceWords: 10,
        normalizedWer: wer,
        exactWer: wer,
        hypotheses: [{ id: "h1", hypothesis: "x", referenceWords: 10, normalizedErrors: wer * 10, exactReferenceWords: 10, exactErrors: wer * 10 }],
      },
    });
    let report: Record<string, unknown>;
    const writes: Promise<unknown>[] = [];
    if (command === "inspect-audio") {
      const split = value("--split");
      const exited = readFile(split, "utf8")
        .then((text) => {
          const clips: Record<string, unknown> = {};
          for (const line of text.trim().split("\n")) clips[(JSON.parse(line) as { id: string }).id] = { container: "wav", sampleRateHz: 16_000, channels: 1, durationSec: 2, ...options.actualAudio };
          const errors: Record<string, string> = {};
          for (const [id, message] of Object.entries(options.undecodable ?? {})) {
            delete clips[id];
            errors[id] = message;
          }
          return writeFile(value("--report"), JSON.stringify({ ok: true, clips, errors }));
        })
        .then(() => ({ code: 0, signal: null }));
      return { pid: 1, send() {}, exited, stop: () => exited };
    }
    if (command === "evaluate") {
      report = evaluation(rest.includes("--adapter") ? 0.1 : value("--model").endsWith("fused") ? 0.1 : 0.3);
    } else if (command === "train") {
      const out = value("--out");
      const adapter = Buffer.from("adapter-bytes");
      writes.push(
        mkdir(out, { recursive: true }).then(() =>
          Promise.all([writeFile(join(out, "adapters.safetensors"), adapter), writeFile(join(out, "adapter_config.json"), "{}")]),
        ),
      );
      if (options.mutateAudioDuringTrain) writes.push(writeFile(options.mutateAudioDuringTrain, "swapped audio"));
      if (options.mutateModelDuringTrain) writes.push(writeFile(join(options.mutateModelDuringTrain, "model.safetensors"), "tampered"));
      report = { ok: true, adapterSha256: sha(adapter), steps: 4, config: { rank: 8, seed: 0 } };
    } else {
      const out = value("--out");
      const fused = Buffer.from("fused-bytes");
      writes.push(mkdir(out, { recursive: true }).then(() => writeFile(join(out, "model.safetensors"), fused)));
      report = { ok: true, fusedSha256: sha(fused) };
    }
    const exited = Promise.all(writes)
      .then(() => writeFile(value("--report"), JSON.stringify(report)))
      .then(() => ({ code: 0, signal: null }));
    return { pid: 1, send() {}, exited, stop: () => exited };
  };
  return { start, calls };
}

test("the runner admits, trains, reloads and records provenance bound to hashed evidence", async () => {
  const { root, model, manifestPath } = await corpus();
  try {
    const worker = fakeWorker();
    const result = await runAudioAdapterTraining({
      manifestPath,
      routeId: "local-mlx-whisper-lora",
      modelDirectory: model,
     
      python: "python3",
      workerPath: "worker.py",
      outputDir: join(root, "out"),
      start: worker.start,
      now: () => new Date("2026-10-13T00:00:00Z"),
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(worker.calls, ["inspect-audio", "evaluate", "train", "evaluate", "fuse", "evaluate"]);
    if (result.status !== "completed") return;
    const written = audioTrainingProvenanceSchema.parse(JSON.parse(await readFile(result.provenancePath, "utf8")));
    assert.equal(written.artifactLocality, "local-weights");
    assert.equal(written.measurements.base.normalizedWer, 0.3);
    assert.equal(written.measurements.adapterReloaded.normalizedWer, 0.1);
    assert.equal(written.adapter.sha256, sha("adapter-bytes"));
    assert.equal(written.model.weightsSha256, sha("weights"));
    assert.deepEqual(written.splits.test!.speakerIds, ["spk-b"]);
    // Row 1558 repair: consent, model revision and held-out evidence are bound into the record.
    assert.equal(written.consent.status, "not-applicable");
    assert.equal(written.consent.requiredForTask, false);
    assert.deepEqual(written.consent.speakers.map((speaker) => speaker.speakerId), ["spk-a", "spk-b"]);
    assert.match(written.consent.digestSha256, /^[0-9a-f]{64}$/u);
    assert.equal(written.model.revisionSource, "content-digest");
    assert.match(written.model.revision, /^sha256:[0-9a-f]{64}$/u);
    assert.ok(!written.model.id.startsWith("/"), "the model id is a name, not a path");
    assert.equal(written.heldOutEvidence.speakerDisjoint, true);
    assert.equal(written.heldOutEvidence.sessionDisjoint, true);
    assert.equal(written.comparison.normalized.baseErrors, 3);
    assert.equal(written.comparison.normalized.adapterErrors, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a tampered audio file is rejected before any worker starts", async () => {
  const { root, model, manifestPath } = await corpus();
  try {
    await writeFile(join(root, "audio", "t1.wav"), "different bytes");
    const worker = fakeWorker();
    const result = await runAudioAdapterTraining({
      manifestPath, routeId: "local-mlx-whisper-lora", modelDirectory: model, python: "python3", workerPath: "w.py", outputDir: join(root, "out"), start: worker.start,
    });
    assert.equal(result.status, "rejected");
    assert.deepEqual(worker.calls, []);
    if (result.status === "rejected") assert.equal(result.rejections[0]?.code, "audio-evidence-failed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("model evidence changing during training voids the run and writes no provenance", async () => {
  const { root, model, manifestPath } = await corpus();
  try {
    const worker = fakeWorker({ mutateModelDuringTrain: model });
    const result = await runAudioAdapterTraining({
      manifestPath, routeId: "local-mlx-whisper-lora", modelDirectory: model, python: "python3", workerPath: "w.py", outputDir: join(root, "out"), start: worker.start,
    });
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(result.stage, "evidence-changed");
    await assert.rejects(readFile(join(root, "out", "provenance.json")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unqualified route is rejected before any audio is read", async () => {
  const { root, model, manifestPath } = await corpus();
  try {
    const worker = fakeWorker();
    const result = await runAudioAdapterTraining({
      manifestPath, routeId: "local-music-generation-adapter", modelDirectory: model, python: "python3", workerPath: "w.py", outputDir: join(root, "out"), start: worker.start,
    });
    assert.equal(result.status, "rejected");
    assert.deepEqual(worker.calls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const runWith = (root: string, model: string, manifestPath: string, extra: Partial<Parameters<typeof runAudioAdapterTraining>[0]>) =>
  runAudioAdapterTraining({ manifestPath, routeId: "local-mlx-whisper-lora", modelDirectory: model, python: "python3", workerPath: "w.py", outputDir: join(root, "out"), ...extra });

test("a pre-aborted signal starts no worker and writes no provenance", async () => {
  const { root, model, manifestPath } = await corpus();
  try {
    const worker = fakeWorker();
    const controller = new AbortController();
    controller.abort();
    const result = await runWith(root, model, manifestPath, { start: worker.start, signal: controller.signal });
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(result.stage, "aborted");
    assert.deepEqual(worker.calls, []);
    await assert.rejects(readFile(join(root, "out", "provenance.json")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("real audio that differs from the manifest or the route is rejected, not resampled", async () => {
  for (const [actualAudio, code] of [
    [{ sampleRateHz: 8_000 }, "incompatible-codec"],
    [{ channels: 2 }, "incompatible-codec"],
    [{ container: "flac" }, "unsupported-container"],
  ] as const) {
    const { root, model, manifestPath } = await corpus();
    try {
      const worker = fakeWorker({ actualAudio });
      const result = await runWith(root, model, manifestPath, { start: worker.start });
      assert.equal(result.status, "rejected");
      if (result.status === "rejected") {
        assert.equal(result.stage, "audio-evidence");
        assert.ok(result.rejections.some((rejection) => rejection.code === code));
      }
      assert.deepEqual(worker.calls, ["inspect-audio"]);
      await assert.rejects(readFile(join(root, "out", "provenance.json")));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("a manifest declaring stereo is rejected at admission for a mono route", () => {
  const m = manifest({}, [clip("t1", "train", { channels: 2 }), clip("t2", "train"), clip("h1", "test")]);
  assert.ok(codes(m).includes("incompatible-codec"));
});

test("a symlink that leaves the manifest folder is rejected even when its digest matches", async () => {
  const { root, model, manifestPath } = await corpus();
  const outside = await mkdtemp(join(tmpdir(), "orvlet-row1558-outside-"));
  try {
    const bytes = Buffer.from("audio-t1");
    await writeFile(join(outside, "t1.wav"), bytes);
    await rm(join(root, "audio", "t1.wav"));
    await symlink(join(outside, "t1.wav"), join(root, "audio", "t1.wav"));
    const worker = fakeWorker();
    const result = await runWith(root, model, manifestPath, { start: worker.start });
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") assert.match(result.rejections[0]!.message, /outside the manifest folder/);
    assert.deepEqual(worker.calls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("a symlink that stays inside the manifest folder is accepted", async () => {
  const { root, model, manifestPath } = await corpus();
  try {
    await mkdir(join(root, "store"));
    await writeFile(join(root, "store", "t1.wav"), "audio-t1");
    await rm(join(root, "audio", "t1.wav"));
    await symlink(join(root, "store", "t1.wav"), join(root, "audio", "t1.wav"));
    const result = await runWith(root, model, manifestPath, { start: fakeWorker().start });
    assert.equal(result.status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("audio changing during training voids the run and writes no provenance", async () => {
  const { root, model, manifestPath } = await corpus();
  try {
    const worker = fakeWorker({ mutateAudioDuringTrain: join(root, "audio", "t1.wav") });
    const result = await runWith(root, model, manifestPath, { start: worker.start });
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(result.stage, "evidence-changed");
    await assert.rejects(readFile(join(root, "out", "provenance.json")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("undecodable, empty or truncated audio with a matching digest gets a per-clip undecodable-audio code", async () => {
  const { root, model, manifestPath } = await corpus();
  try {
    const worker = fakeWorker({ undecodable: { t1: "decoding failed: could not open/decode file", h1: "truncated: decodes to 40960 of 93680 frames its header declares" } });
    const result = await runWith(root, model, manifestPath, { start: worker.start });
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") {
      assert.equal(result.stage, "audio-evidence");
      const found = result.rejections.filter((rejection) => rejection.code === "undecodable-audio").map((rejection) => rejection.clipId).sort();
      assert.deepEqual(found, ["h1", "t1"]);
      assert.ok(result.rejections.every((rejection) => rejection.code === "undecodable-audio"), "no other code for these clips");
    }
    assert.deepEqual(worker.calls, ["inspect-audio"]);
    await assert.rejects(readFile(join(root, "out", "provenance.json")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the model identity is a pinned revision: snapshot commit, download metadata, source file, else content digest", async () => {
  const { resolveAudioModelIdentity } = await import("../packages/desktop/src/main/training/audioModelIdentityV153Row1558.ts");
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1558-identity-"));
  try {
    const commit = "77fa3f52b482ec80d086df55f893065a9baab172";
    const snapshot = join(root, "hub", "models--mlx-community--whisper-tiny-asr-fp16", "snapshots", commit);
    await mkdir(snapshot, { recursive: true });
    await writeFile(join(snapshot, "model.safetensors"), "w");
    assert.deepEqual(await resolveAudioModelIdentity(snapshot), { id: "mlx-community--whisper-tiny-asr-fp16".replace("--", "/"), revision: commit, revisionSource: "huggingface-snapshot" });

    const downloaded = join(root, "org--name");
    await mkdir(join(downloaded, ".cache", "huggingface", "download"), { recursive: true });
    await writeFile(join(downloaded, "model.safetensors"), "w");
    await writeFile(join(downloaded, ".cache", "huggingface", "download", "model.safetensors.metadata"), `${commit}\netag\n123\n`);
    assert.deepEqual(await resolveAudioModelIdentity(downloaded), { id: "org/name", revision: commit, revisionSource: "huggingface-download-metadata" });

    const sourced = join(root, "sourced");
    await mkdir(sourced);
    await writeFile(join(sourced, "model.safetensors"), "w");
    await writeFile(join(sourced, "orvlet-model-source.json"), JSON.stringify({ schema: "orvlet.model-source", repo: "acme/speech", revision: commit }));
    assert.deepEqual(await resolveAudioModelIdentity(sourced), { id: "acme/speech", revision: commit, revisionSource: "model-source-file" });

    const plain = join(root, "plain");
    await mkdir(plain);
    await writeFile(join(plain, "model.safetensors"), "w");
    const first = await resolveAudioModelIdentity(plain);
    assert.equal(first.revisionSource, "content-digest");
    assert.equal(first.id, "plain");
    await writeFile(join(plain, "model.safetensors"), "changed");
    assert.notEqual((await resolveAudioModelIdentity(plain)).revision, first.revision, "a changed byte is a different revision");
    // Two metadata files disagreeing is not a revision.
    await writeFile(join(downloaded, ".cache", "huggingface", "download", "other.metadata"), `${"a".repeat(40)}\n`);
    assert.equal((await resolveAudioModelIdentity(downloaded)).revisionSource, "content-digest");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("voice consent is bound into the record, and a missing consent never reaches it", () => {
  const consented = (id: string, split: "train" | "test", reference: string) =>
    clip(id, split, { rights: { license: "CC-BY-4.0", rightsHolder: "Owner", voiceConsent: "speaker-consent-recorded", consentReference: reference } });
  const cloning = manifest({ task: "voice-cloning" }, [consented("t1", "train", "consent-form-7"), consented("h1", "test", "consent-form-8")]);
  const record = buildAudioTrainingConsent(cloning, sha);
  assert.equal(record.requiredForTask, true);
  assert.equal(record.status, "recorded");
  assert.deepEqual(record.speakers.find((speaker) => speaker.speakerId === "spk-a")?.consentReferences, ["consent-form-7"]);
  const changed = buildAudioTrainingConsent(manifest({ task: "voice-cloning" }, [consented("t1", "train", "consent-form-9"), consented("h1", "test", "consent-form-8")]), sha);
  assert.notEqual(changed.digestSha256, record.digestSha256, "the digest follows the consent references");
  assert.throws(() => buildAudioTrainingConsent(manifest({ task: "voice-cloning" }), sha), /needs a recorded consent/u);
  assert.throws(
    () => buildAudioTrainingConsent(manifest({}, [clip("t1", "train", { rights: { license: "CC-BY-4.0", rightsHolder: "Owner", voiceConsent: "none" } }), clip("h1", "test")]), sha),
    /no voice consent/u,
  );
  // Admission also refuses "none" for recognition so a late throw cannot happen after training.
  const none = manifest({}, [clip("t1", "train", { rights: { license: "CC-BY-4.0", rightsHolder: "Owner", voiceConsent: "none" } }), clip("h1", "test")]);
  assert.ok(codes(none).includes("voice-consent-missing"));
});

test("the paired bootstrap calls a large consistent gain significant and a six-word wobble not significant", () => {
  const clips = (errors: number[]) => errors.map((count, index) => ({ id: `c${index}`, referenceWords: 20, errors: count }));
  const base = clips(Array.from({ length: 60 }, () => 6));
  const better = compareWerPaired(base, clips(Array.from({ length: 60 }, () => 2)));
  assert.equal(better.significantImprovement, true);
  assert.ok(better.delta! < 0 && better.ci95High! < 0);
  const noisy = compareWerPaired(base, clips(Array.from({ length: 60 }, (_, index) => (index % 2 === 0 ? 7 : 5))));
  assert.equal(noisy.delta, 0);
  assert.equal(noisy.significantImprovement, false);
  assert.ok(noisy.ci95Low! < 0 && noisy.ci95High! > 0);
  assert.deepEqual(compareWerPaired(base, clips(Array.from({ length: 60 }, () => 2))), better, "same seed, same interval");
  assert.throws(() => compareWerPaired(base, clips([1])), /different held-out clips/u);
});

test("the managed environment job installs the pinned speech packages only when asked, offline of any audio-device library", async () => {
  const { runEnvironmentJob } = await import("../packages/desktop/src/main/training/trainingExports.ts");
  const run = async (includeAudioTraining: boolean) => {
    const steps: Array<{ python: string; args: readonly string[] }> = [];
    const finished: unknown[] = [];
    const context = {
      runner: {
        runStep: async (_id: string, _label: string, python: string, args: readonly string[]) => {
          steps.push({ python, args });
          return { code: 0, tail: [] };
        },
      },
      finish: (_id: string, outcome: unknown) => finished.push(outcome),
    };
    await runEnvironmentJob(context as never, { id: "job" } as never, { basePython: "/base/python3", environment: "/env", includeGgufConversion: false, includeAudioTraining, networkEnv: {} }, async () => undefined);
    return { steps, finished };
  };
  const withAudio = await run(true);
  const install = withAudio.steps[1]!;
  assert.equal(install.python, "/env/bin/python3");
  for (const pin of ["mlx-audio==0.4.8", "miniaudio==1.71", "cffi==2.1.0", "scipy==1.18.0", "mlx-lm==0.31.3"]) assert.ok(install.args.includes(pin), pin);
  assert.ok(install.args.includes("--no-deps") && install.args.includes("--only-binary=:all:"));
  assert.ok(!install.args.some((arg) => /sounddevice|pyaudio/u.test(arg)));
  assert.deepEqual(withAudio.finished, [{ outputPath: "/env" }]);
  const without = await run(false);
  assert.ok(!without.steps[1]!.args.some((arg) => arg.startsWith("mlx-audio")));
});

test("a nonexistent or non-folder model directory returns a structured failure, not a thrown ENOENT", async () => {
  const { root, manifestPath } = await corpus();
  try {
    const worker = fakeWorker();
    const missing = await runWith(root, join(root, "no-such-model"), manifestPath, { start: worker.start });
    assert.equal(missing.status, "failed");
    if (missing.status === "failed") {
      assert.equal(missing.stage, "model");
      assert.match(missing.message, /no-such-model/);
    }
    const notFolder = await runWith(root, manifestPath, manifestPath, { start: worker.start });
    assert.equal(notFolder.status, "failed");
    assert.deepEqual(worker.calls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a named pipe standing in for an audio file is rejected at once instead of hanging the hash", { timeout: 20_000 }, async () => {
  const { root, model, manifestPath } = await corpus();
  try {
    await rm(join(root, "audio", "t1.wav"));
    execFileSync("mkfifo", [join(root, "audio", "t1.wav")]);
    const worker = fakeWorker();
    const result = await runWith(root, model, manifestPath, { start: worker.start });
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") {
      assert.equal(result.stage, "audio-evidence");
      assert.match(result.rejections[0]!.message, /not a regular file/);
    }
    assert.deepEqual(worker.calls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
