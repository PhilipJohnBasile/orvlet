import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  admitTemporalAdapterPlan,
  judgeTemporalCheckpointQualification,
  judgeTemporalQualification,
  LTX_CHECKPOINT_ID,
  LTX_MPS_BACKEND,
  temporalAdapterRequestPlanSchema,
  temporalCheckpointQualificationReportSchema,
  TEMPORAL_ROUTES,
  temporalQualificationReportSchema,
  TEMPORAL_ADAPTER_REFERENCE_ROUTE,
  type TemporalAdapterPlan,
  type TemporalAdapterRequestPlan,
  type TemporalClip,
} from "../packages/shared/src/train-and-export/index.ts";
import { TemporalAdapterQualificationV153Row1560 } from "../packages/desktop/src/main/training/temporalAdapterQualificationV153Row1560.ts";
import { startTrainingProcess } from "../packages/desktop/src/main/training/trainingProcess.ts";

const SCRIPT = join(import.meta.dirname, "../packages/desktop/native/train-worker/orvlet_temporal_adapter.py");
const PYTHON = ["/opt/homebrew/bin/python3.14", "/opt/homebrew/bin/python3.13", "/opt/homebrew/bin/python3.12"].find((path) => existsSync(path));
const hasMlx = PYTHON
  ? (() => {
      try {
        execFileSync(PYTHON, ["-I", "-c", "import mlx.core, numpy"], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    })()
  : false;

const digestOf = (n: number) => n.toString(16).padStart(64, "0");
function clip(index: number, split: "train" | "heldout", overrides: Partial<TemporalClip> = {}): TemporalClip {
  return {
    id: `${split}-${index}`,
    sha256: digestOf(split === "train" ? index + 1 : index + 1000),
    split,
    license: "CC0-1.0",
    trainingPermitted: true,
    containsPeople: false,
    consentedSubjects: false,
    container: "npz-raw-v1",
    frames: 8,
    fps: 8,
    width: 8,
    height: 8,
    audio: { sampleRate: 800, samples: 800 },
    provenance: "test fixture",
    ...overrides,
  };
}
function plan(overrides: Partial<TemporalAdapterPlan> = {}): TemporalAdapterPlan {
  return {
    route: { ...TEMPORAL_ADAPTER_REFERENCE_ROUTE },
    target: "local",
    platform: { os: "darwin", arch: "arm64", memoryBytes: 64 * 2 ** 30, freeDiskBytes: 50 * 2 ** 30 },
    clips: [clip(0, "train"), clip(1, "train"), clip(0, "heldout")],
    encoders: { video: "orvlet-raw-latent-v1", audio: "orvlet-frame-aligned-audio-features-v1", text: null },
    hyperparameters: { rank: 4, steps: 100, batchSize: 4, learningRate: 0.003 },
    ...overrides,
  };
}
const codes = (value: TemporalAdapterPlan) => admitTemporalAdapterPlan(value).issues.map((issue) => issue.code);

test("a licensed, aligned plan for the reference route is admitted with bounded estimates", () => {
  const result = admitTemporalAdapterPlan(plan());
  assert.equal(result.admitted, true, JSON.stringify(result.issues));
  assert.equal(result.route?.status, "qualified");
  assert.equal(result.summary.trainClips, 2);
  assert.equal(result.summary.heldoutClips, 1);
  assert.ok((result.summary.estimatedMemoryBytes ?? 0) > 0);
});

test("unknown checkpoints and backends are refused, never guessed", () => {
  assert.deepEqual(codes(plan({ route: { checkpointId: "acme/unknown-video", backend: "mlx-metal-lora" } })), ["unknown-route"]);
  assert.deepEqual(codes(plan({ route: { checkpointId: TEMPORAL_ADAPTER_REFERENCE_ROUTE.checkpointId, backend: "torch-cuda" } })), ["unknown-route"]);
});

test("LTX-Video on Metal is refused and the external route lists its CUDA requirements", () => {
  const ltx = (backend: string, target: "local" | "external", os: "darwin" | "linux" = "darwin") =>
    admitTemporalAdapterPlan(
      plan({
        route: { checkpointId: "Lightricks/LTX-Video", backend },
        target,
        platform: { os, arch: os === "darwin" ? "arm64" : "x64", memoryBytes: 64 * 2 ** 30, freeDiskBytes: 50 * 2 ** 30 },
        encoders: { video: "ltx-video-vae", audio: null, text: "t5-xxl" },
        clips: [
          clip(0, "train", { container: "mp4-h264", frames: 25, width: 704, height: 480, audio: null }),
          clip(0, "heldout", { container: "mp4-h264", frames: 25, width: 704, height: 480, audio: null }),
        ],
        hyperparameters: { rank: 16, steps: 500, batchSize: 1, learningRate: 0.0001 },
      }),
    );
  const metal = ltx("mlx-metal-lora", "local");
  assert.equal(metal.admitted, false);
  assert.ok(metal.issues.some((issue) => issue.code === "route-not-qualified"));
  const cudaOnMac = ltx("diffusers-torch-cuda-lora", "local");
  assert.equal(cudaOnMac.admitted, false);
  assert.ok(cudaOnMac.issues.some((issue) => issue.code === "unsupported-on-platform" && /Metal/u.test(issue.message)));
  assert.ok(cudaOnMac.externalRequirements?.notOnThisMac.some((line) => /bitsandbytes/u.test(line)));
  const external = ltx("diffusers-torch-cuda-lora", "external", "linux");
  assert.equal(external.admitted, true, JSON.stringify(external.issues));
  assert.equal(external.route?.status, "external-only");
  assert.equal(external.externalRequirements?.figuresAreUnverified, true);
});

test("unmatched encoders, bad frame counts, resolution and audio alignment are all reported", () => {
  const bad = plan({
    encoders: { video: "other-vae", audio: null, text: "t5-xxl" },
    clips: [
      clip(0, "train", { frames: 40 }),
      clip(1, "train", { audio: { sampleRate: 800, samples: 799 } }),
      clip(2, "train", { audio: null }),
      clip(3, "train", { audio: { sampleRate: 16000, samples: 16000 } }),
      clip(4, "train", { width: 12 }),
      clip(5, "train", { fps: 7, audio: { sampleRate: 800, samples: 800 } }),
      clip(0, "heldout"),
    ],
  });
  const found = new Set(codes(bad));
  for (const code of ["encoder-mismatch", "frame-count-unsupported", "audio-misaligned", "audio-required", "audio-sample-rate-unsupported", "resolution-unsupported"] as const) {
    assert.ok(found.has(code), `${code} in ${[...found].join(",")}`);
  }
});

test("licenses, consent, held-out presence and held-out leakage are enforced", () => {
  assert.ok(codes(plan({ clips: [clip(0, "train", { license: "all-rights-reserved" }), clip(0, "heldout")] })).includes("license-not-allowed"));
  assert.ok(codes(plan({ clips: [clip(0, "train", { trainingPermitted: false }), clip(0, "heldout")] })).includes("training-not-permitted"));
  assert.ok(codes(plan({ clips: [clip(0, "train", { containsPeople: true }), clip(0, "heldout")] })).includes("consent-missing"));
  assert.ok(codes(plan({ clips: [clip(0, "train")] })).includes("no-heldout-clips"));
  assert.ok(codes(plan({ clips: [clip(0, "heldout")] })).includes("no-train-clips"));
  assert.ok(codes(plan({ clips: [clip(0, "train"), clip(0, "heldout", { sha256: digestOf(1) })] })).includes("heldout-overlap"));
  assert.ok(codes(plan({ clips: [clip(0, "train"), clip(0, "train"), clip(0, "heldout")] })).includes("duplicate-clip"));
});

test("resource limits and disk are enforced", () => {
  assert.ok(codes(plan({ hyperparameters: { rank: 64, steps: 100, batchSize: 4, learningRate: 0.001 } })).includes("resource-limit"));
  assert.ok(codes(plan({ hyperparameters: { rank: 4, steps: 10_000, batchSize: 4, learningRate: 0.001 } })).includes("resource-limit"));
  assert.ok(codes(plan({ platform: { os: "darwin", arch: "arm64", memoryBytes: 64 * 2 ** 20, freeDiskBytes: 50 * 2 ** 30 } })).includes("resource-limit"));
  assert.ok(codes(plan({ platform: { os: "darwin", arch: "arm64", memoryBytes: 64 * 2 ** 30, freeDiskBytes: 10 } })).includes("disk-limit"));
});

test("the verdict judges the report itself and rejects each failure mode", () => {
  const good = temporalQualificationReportSchema.parse({
    format: "orvlet.temporal-adapter-qualification",
    version: 1,
    route: "r",
    baseSHA256: digestOf(1),
    adapterSHA256: digestOf(2),
    trainClips: 4,
    heldoutClips: 2,
    frames: 8,
    fps: 8,
    rank: 4,
    steps: 10,
    finalTrainLoss: 0.01,
    heldout: { baseLoss: 0.02, adapterLoss: 0.01, zeroInitAdapterLoss: 0.02, improvement: 0.5, perFrameBase: [0.02], perFrameAdapter: [0.01] },
    alignment: { alignedAudioLoss: 0.01, audioShiftedByThreeFramesLoss: 0.02, reversedFrameTimesLoss: 0.03, audioSamplesPerFrame: 100 },
    reload: { adapterLoss: 0.01, baseLoss: 0.02, perFrameAdapter: [0.01], adapterChangesOutput: true },
    baseParametersUnchanged: true,
    trainableParameters: 100,
    frozenParameters: 1000,
    device: "Device(gpu, 0)",
    seconds: 1,
  });
  assert.deepEqual(judgeTemporalQualification(good), { qualified: true, failures: [] });
  const worse = (patch: object) => judgeTemporalQualification({ ...good, ...patch } as typeof good);
  assert.equal(worse({ heldout: { ...good.heldout, adapterLoss: 0.019 } }).qualified, false);
  assert.equal(worse({ alignment: { ...good.alignment, audioShiftedByThreeFramesLoss: 0.01 } }).qualified, false);
  assert.equal(worse({ alignment: { ...good.alignment, reversedFrameTimesLoss: 0.01 } }).qualified, false);
  assert.equal(worse({ reload: { ...good.reload, adapterLoss: 0.0101 } }).qualified, false);
  assert.equal(worse({ reload: { ...good.reload, adapterChangesOutput: false } }).qualified, false);
  assert.equal(worse({ baseParametersUnchanged: false }).qualified, false);
  assert.equal(worse({ heldout: { ...good.heldout, zeroInitAdapterLoss: 0.5 } }).qualified, false);
});

test("the request schema rejects relative paths and unknown fields", () => {
  const base = { ...plan(), clips: plan().clips.map((c) => ({ ...c, path: "relative.npz" })) };
  const { platform: _platform, ...request } = base;
  assert.equal(temporalAdapterRequestPlanSchema.safeParse(request).success, false);
});

const realOptions = { skip: hasMlx ? false : "No python with mlx and numpy on this machine." } as const;

async function synthesized(root: string, seed: number, train: number, heldout: number) {
  await mkdir(root, { recursive: true });
  execFileSync(PYTHON!, ["-I", SCRIPT, "synthesize", join(root, "clips"), String(seed), String(train), String(heldout)], { stdio: "pipe" });
  const manifest = JSON.parse(await readFile(join(root, "clips", "manifest.json"), "utf8")) as { clips: (TemporalClip & { path: string })[] };
  return manifest.clips;
}
function service(root: string) {
  return new TemporalAdapterQualificationV153Row1560({
    trainingRoot: join(root, "training"),
    script: SCRIPT,
    python: async () => PYTHON!,
    env: { HOME: root },
    startProcess: startTrainingProcess,
    now: () => 1_700_000_000_000,
    platform: () => ({ os: "darwin", arch: "arm64", memoryBytes: 64 * 2 ** 30, freeDiskBytes: async () => 50 * 2 ** 30 }),
    timeoutMs: 5 * 60_000,
  });
}
function requestFor(clips: (TemporalClip & { path: string })[], overrides: Partial<TemporalAdapterRequestPlan> = {}): TemporalAdapterRequestPlan {
  return temporalAdapterRequestPlanSchema.parse({
    route: { ...TEMPORAL_ADAPTER_REFERENCE_ROUTE },
    target: "local",
    clips,
    encoders: { video: "orvlet-raw-latent-v1", audio: "orvlet-frame-aligned-audio-features-v1", text: null },
    hyperparameters: { rank: 4, steps: 300, batchSize: 8, learningRate: 0.003 },
    seed: 7,
    ...overrides,
  });
}

test("real MLX training qualifies the reference route on held-out clips with an independent reload", realOptions, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1560-"));
  try {
    const clips = await synthesized(root, 7, 24, 8);
    const outcome = await service(root).qualify(requestFor(clips), new AbortController().signal);
    assert.equal(outcome.admission.admitted, true);
    const record = outcome.record!;
    assert.equal(record.verdict.qualified, true, record.verdict.failures.join("; "));
    assert.ok(record.report.heldout.adapterLoss < record.report.heldout.baseLoss * 0.9);
    assert.equal(record.independentReload.matchesReport, true);
    assert.equal(record.report.baseParametersUnchanged, true);
    assert.equal(record.report.heldoutClips, 8);
    assert.ok(record.report.alignment.audioShiftedByThreeFramesLoss > record.report.alignment.alignedAudioLoss);
    const saved = JSON.parse(await readFile(join(record.directory, "qualification.json"), "utf8"));
    assert.equal(saved.verdict.qualified, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a changed or missing clip is refused before any training starts", realOptions, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1560-"));
  try {
    const clips = await synthesized(root, 11, 6, 2);
    const svc = service(root);
    const tampered = clips.map((c, index) => (index === 0 ? { ...c, sha256: digestOf(99) } : c));
    const review = await svc.review(requestFor(tampered));
    assert.equal(review.admitted, false);
    assert.ok(review.issues.some((issue) => issue.code === "clip-hash-mismatch" && issue.clipId === "train-000"));
    const outcome = await svc.qualify(requestFor(tampered), new AbortController().signal);
    assert.equal(outcome.admission.admitted, false);
    assert.equal(outcome.record, undefined);
    const unreadable = clips.map((c, index) => (index === 1 ? { ...c, path: join(root, "missing.npz") } : c));
    const missing = await svc.review(requestFor(unreadable));
    assert.ok(missing.issues.some((issue) => issue.code === "clip-unreadable"));
    await assert.rejects(() => readFile(join(root, "training", "temporal")), /ENOENT/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the worker refuses a bundle whose audio or frame times do not match its manifest", realOptions, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1560-"));
  try {
    const clips = await synthesized(root, 3, 6, 2);
    const damaged = clips[0]!;
    // Drop 10 audio samples but keep the manifest's claim, then record the new file hash honestly.
    execFileSync(
      PYTHON!,
      ["-I", "-c", "import numpy as np,sys\nb=np.load(sys.argv[1])\nnp.savez(sys.argv[1], video=b['video'], audio=b['audio'][:-10], pts_ms=b['pts_ms'])", damaged.path],
      { stdio: "pipe" },
    );
    const { createHash } = await import("node:crypto");
    const sha256 = createHash("sha256").update(await readFile(damaged.path)).digest("hex");
    const withNewHash = clips.map((c, index) => (index === 0 ? { ...c, sha256 } : c));
    const svc = service(root);
    const review = await svc.review(requestFor(withNewHash));
    assert.equal(review.admitted, true, "the manifest is internally consistent, so only the worker can see the damage");
    await assert.rejects(svc.qualify(requestFor(withNewHash), new AbortController().signal), /audio samples for 8 frames/u);
    const second = await synthesized(join(root, "b"), 4, 6, 2);
    const shifted = second[1]!;
    execFileSync(
      PYTHON!,
      ["-I", "-c", "import numpy as np,sys\nb=np.load(sys.argv[1])\nnp.savez(sys.argv[1], video=b['video'], audio=b['audio'], pts_ms=b['pts_ms']+40)", shifted.path],
      { stdio: "pipe" },
    );
    const sha2 = createHash("sha256").update(await readFile(shifted.path)).digest("hex");
    const retimed = second.map((c, index) => (index === 1 ? { ...c, sha256: sha2 } : c));
    await assert.rejects(svc.qualify(requestFor(retimed), new AbortController().signal), /frame times .* do not match 8 fps/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the worker refuses a reload against a different base checkpoint or a changed adapter", realOptions, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1560-"));
  try {
    const clips = await synthesized(root, 5, 8, 3);
    const outcome = await service(root).qualify(requestFor(clips, { hyperparameters: { rank: 2, steps: 40, batchSize: 4, learningRate: 0.003 } }), new AbortController().signal);
    const dir = outcome.record!.directory;
    const job = (basePath: string, adapterPath: string) => ({ protocol: 1, clips, basePath, adapterPath, adapterMeta: join(dir, "adapter.json") });
    const run = async (name: string, value: object) => {
      const path = join(root, `${name}.json`);
      await writeFile(path, JSON.stringify(value));
      try {
        execFileSync(PYTHON!, ["-I", SCRIPT, "reload", path], { stdio: "pipe" });
        return { ok: true, stderr: "" };
      } catch (error) {
        return { ok: false, stderr: String((error as { stderr?: Buffer }).stderr ?? "") };
      }
    };
    assert.equal((await run("good", job(join(dir, "base.safetensors"), join(dir, "adapter.safetensors")))).ok, true);
    // Swapping the adapter file for the base file changes the adapter digest.
    const wrongAdapter = await run("wrong-adapter", job(join(dir, "base.safetensors"), join(dir, "base.safetensors")));
    assert.equal(wrongAdapter.ok, false);
    assert.match(wrongAdapter.stderr, /adapter file changed/u);
    const wrongBase = await run("wrong-base", job(join(dir, "adapter.safetensors"), join(dir, "adapter.safetensors")));
    assert.equal(wrongBase.ok, false);
    assert.match(wrongBase.stderr, /does not match the checkpoint/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a trailing-garbage npz is refused even when its hash is recomputed (regression)", realOptions, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1560-"));
  try {
    const clips = await synthesized(root, 21, 6, 2);
    const { createHash } = await import("node:crypto");
    const { appendFile } = await import("node:fs/promises");
    const polluted = clips[0]!;
    await appendFile(polluted.path, Buffer.from("TRAILING-GARBAGE-AFTER-A-VALID-ARCHIVE"));
    const sha256 = createHash("sha256").update(await readFile(polluted.path)).digest("hex");
    const request = requestFor(clips.map((c, index) => (index === 0 ? { ...c, sha256 } : c)));
    const svc = service(root);
    assert.equal((await svc.review(request)).admitted, true, "Main cannot see the extra bytes; only the worker can");
    await assert.rejects(svc.qualify(request, new AbortController().signal), /unexpected bytes before or after the archive|bytes outside its npz archive structure/u);
    // Bytes in front of the archive are refused too.
    const clean = await synthesized(join(root, "b"), 22, 6, 2);
    const prefixed = clean[1]!;
    await writeFile(prefixed.path, Buffer.concat([Buffer.from("PREFIX"), await readFile(prefixed.path)]));
    const prefixedSha = createHash("sha256").update(await readFile(prefixed.path)).digest("hex");
    await assert.rejects(
      svc.qualify(requestFor(clean.map((c, index) => (index === 1 ? { ...c, sha256: prefixedSha } : c))), new AbortController().signal),
      /not a plain npz archive|bytes outside its npz archive structure/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- exact public checkpoint route (LTX-Video 0.9.1 on MPS)

const ltxRoute = TEMPORAL_ROUTES.find((route) => route.checkpointId === LTX_CHECKPOINT_ID && route.backend === LTX_MPS_BACKEND)!;
function ltxClip(index: number, split: "train" | "heldout", overrides: Partial<TemporalClip> = {}): TemporalClip {
  return clip(index, split, {
    container: "mp4-h264",
    frames: 25,
    fps: 24,
    width: 192,
    height: 128,
    audio: { sampleRate: 48_000, samples: 50_000 },
    caption: "a red ball rolls from left to right across a dark background",
    ...overrides,
  });
}
function ltxPlan(overrides: Partial<TemporalAdapterPlan> = {}): TemporalAdapterPlan {
  return plan({
    route: { checkpointId: LTX_CHECKPOINT_ID, backend: LTX_MPS_BACKEND },
    clips: [ltxClip(0, "train"), ltxClip(1, "train"), ltxClip(0, "heldout")],
    encoders: { video: "ltx-video-vae", audio: null, text: "t5-xxl" },
    hyperparameters: { rank: 16, steps: 400, batchSize: 4, learningRate: 0.0002 },
    ...overrides,
  });
}

test("the pinned public LTX-Video route is the only qualified public checkpoint and pins every file it reads", () => {
  assert.equal(ltxRoute.status, "qualified");
  assert.equal(ltxRoute.worker, "ltx-torch-mps");
  assert.equal(ltxRoute.checkpoint?.revision, "0dfb9a9b26f48256bbafc4e9fa337445ff76dc1c");
  assert.ok(ltxRoute.checkpoint!.files.every((file) => /^[0-9a-f]{64}$/u.test(file.sha256)));
  assert.ok(ltxRoute.checkpoint!.files.some((file) => file.path === "transformer/diffusion_pytorch_model.safetensors"));
  assert.ok(ltxRoute.checkpoint!.totalBytes <= 25 * 10 ** 9);
  const publicQualified = TEMPORAL_ROUTES.filter((route) => route.status === "qualified" && route.checkpointId.includes("/") && route.checkpointId.startsWith("Lightricks"));
  assert.equal(publicQualified.length, 1);
  // The earlier MLX LTX entry stays refused and the CUDA entry stays external-only.
  assert.equal(TEMPORAL_ROUTES.find((route) => route.backend === "mlx-metal-lora" && route.checkpointId === LTX_CHECKPOINT_ID)?.status, "unqualified-on-mac");
  assert.equal(TEMPORAL_ROUTES.find((route) => route.backend === "diffusers-torch-cuda-lora")?.status, "external-only");
});

test("mp4 clips with captions and container audio are admitted for the LTX route; audio is optional", () => {
  const result = admitTemporalAdapterPlan(ltxPlan());
  assert.equal(result.admitted, true, JSON.stringify(result.issues));
  assert.ok((result.summary.estimatedMemoryBytes ?? 0) > 18 * 2 ** 30, "the estimate includes the transformer, the text encoder and the VAE");
  const silent = admitTemporalAdapterPlan(ltxPlan({ clips: [ltxClip(0, "train", { audio: null }), ltxClip(0, "heldout", { audio: null })] }));
  assert.equal(silent.admitted, true, JSON.stringify(silent.issues));
});

test("the LTX route refuses missing captions, unmatched encoders, misaligned audio, odd frame counts, oversize clips and small machines", () => {
  const found = (value: TemporalAdapterPlan) => new Set(admitTemporalAdapterPlan(value).issues.map((issue) => issue.code));
  assert.ok(found(ltxPlan({ clips: [ltxClip(0, "train", { caption: undefined }), ltxClip(0, "heldout")] })).has("caption-required"));
  assert.ok(found(ltxPlan({ encoders: { video: "ltx-video-vae", audio: null, text: "clip-l" } })).has("encoder-mismatch"));
  assert.ok(found(ltxPlan({ encoders: { video: "ltx-video-vae", audio: "wav2vec", text: "t5-xxl" } })).has("encoder-mismatch"));
  assert.ok(found(ltxPlan({ encoders: { video: "other-vae", audio: null, text: "t5-xxl" } })).has("encoder-mismatch"));
  assert.ok(found(ltxPlan({ clips: [ltxClip(0, "train", { audio: { sampleRate: 48_000, samples: 49_999 } }), ltxClip(0, "heldout")] })).has("audio-misaligned"));
  assert.ok(found(ltxPlan({ clips: [ltxClip(0, "train", { audio: { sampleRate: 44_100, samples: 45_937 } }), ltxClip(0, "heldout")] })).has("audio-sample-rate-unsupported"));
  assert.ok(found(ltxPlan({ clips: [ltxClip(0, "train", { frames: 24, audio: null }), ltxClip(0, "heldout")] })).has("frame-count-unsupported"));
  assert.ok(found(ltxPlan({ clips: [ltxClip(0, "train", { width: 200 }), ltxClip(0, "heldout")] })).has("resolution-unsupported"));
  assert.ok(found(ltxPlan({ clips: [ltxClip(0, "train", { width: 1024, height: 640 }), ltxClip(0, "heldout")] })).has("resource-limit"));
  assert.ok(found(ltxPlan({ clips: [ltxClip(0, "train", { container: "npz-raw-v1" }), ltxClip(0, "heldout")] })).has("container-unsupported"));
  assert.ok(found(ltxPlan({ hyperparameters: { rank: 64, steps: 400, batchSize: 4, learningRate: 0.0002 } })).has("resource-limit"));
  assert.ok(found(ltxPlan({ platform: { os: "darwin", arch: "arm64", memoryBytes: 16 * 2 ** 30, freeDiskBytes: 50 * 2 ** 30 } })).has("resource-limit"));
  assert.ok(found(ltxPlan({ platform: { os: "linux", arch: "x64", memoryBytes: 64 * 2 ** 30, freeDiskBytes: 50 * 2 ** 30 } })).has("unsupported-on-platform"));
});

function checkpointReport(overrides: Record<string, unknown> = {}) {
  const frames = 25;
  const ptsMs = Array.from({ length: frames }, (_, i) => (i * 1000) / 24);
  const record = (id: string, offset: number | null) => ({
    id, frames, fps: 24, framePtsMs: ptsMs, audioSamples: 50_000, audioSamplesPerFrame: 2000, audioWindowDigest: digestOf(5),
    sync: offset === null ? null : { flashFrame: 9, audioOnsetSample: 18_112, beepFrame: 9.056, offsetFrames: offset },
  });
  return temporalCheckpointQualificationReportSchema.parse({
    format: "orvlet.temporal-checkpoint-adapter-qualification", version: 1, route: "r",
    transformerSHA256: ltxRoute.checkpoint!.transformerSha256, adapterSHA256: digestOf(2),
    trainClips: 24, heldoutClips: 8, frames, latentGrid: [4, 4, 6], fps: 24, rank: 16, steps: 400, batchSize: 4, finalTrainLoss: 0.06,
    heldout: { baseLoss: 0.4, adapterLoss: 0.08, zeroInitAdapterLoss: 0.4, improvement: 0.8, perFrameBase: [0.4, 0.4], perFrameAdapter: [0.08, 0.08] },
    controls: {
      reversedFramesAdapterLoss: 0.116, reversedFramesBaseLoss: 0.35, mismatchedTextAdapterLoss: 0.113, mismatchedTextBaseLoss: 0.42,
      perSigma: { sigmas: [0.5], base: [0.4], adapter: [0.08], reversedBase: [0.4], reversedAdapter: [0.1], mismatchedTextBase: [0.4], mismatchedTextAdapter: [0.1] },
    },
    alignment: { clips: [record("heldout-000", 0.05), record("heldout-001", null)], audioShiftControl: { clipId: "heldout-000", shiftFrames: 3, measured: { flashFrame: 6, audioOnsetSample: 18_112, beepFrame: 9.05, offsetFrames: 3.05 } } },
    reload: { adapterLoss: 0.08, perFrameAdapter: [0.08, 0.08], adapterChangesOutput: true },
    baseParametersUnchanged: true, trainableParameters: 100, frozenParameters: 1000, device: "mps", torch: "2.14.1", seconds: 1,
    ...overrides,
  });
}
const pin = { transformerSha256: ltxRoute.checkpoint!.transformerSha256 };
const reloadOf = (report: ReturnType<typeof checkpointReport>, patch: Record<string, unknown> = {}) => ({
  adapterLoss: report.heldout.adapterLoss, perFrameAdapter: report.heldout.perFrameAdapter, alignment: report.alignment.clips, ...patch,
});

test("the checkpoint verdict rejects each failure mode and accepts a complete report", () => {
  const good = checkpointReport();
  assert.deepEqual(judgeTemporalCheckpointQualification(good, pin, reloadOf(good)), { qualified: true, failures: [] });
  const verdict = (patch: Record<string, unknown>, reload: Record<string, unknown> = {}, p = pin) => {
    const report = checkpointReport(patch);
    return judgeTemporalCheckpointQualification(report, p, reloadOf(report, reload));
  };
  assert.equal(verdict({}, {}, { transformerSha256: digestOf(9) }).qualified, false);
  assert.equal(verdict({ heldout: { ...good.heldout, adapterLoss: 0.37, perFrameAdapter: [0.37, 0.37] }, reload: { ...good.reload, adapterLoss: 0.37, perFrameAdapter: [0.37, 0.37] } }, { adapterLoss: 0.37, perFrameAdapter: [0.37, 0.37] }).qualified, false);
  assert.equal(verdict({ heldout: { ...good.heldout, zeroInitAdapterLoss: 0.41 } }).qualified, false);
  assert.equal(verdict({ controls: { ...good.controls, reversedFramesAdapterLoss: 0.081 } }).qualified, false);
  assert.equal(verdict({ controls: { ...good.controls, mismatchedTextAdapterLoss: 0.081 } }).qualified, false);
  assert.equal(verdict({}, { adapterLoss: 0.0801 }).qualified, false);
  assert.equal(verdict({}, { perFrameAdapter: [0.08, 0.0801] }).qualified, false);
  assert.equal(verdict({ reload: { ...good.reload, adapterChangesOutput: false } }).qualified, false);
  assert.equal(verdict({ baseParametersUnchanged: false }).qualified, false);
  const clips = good.alignment.clips;
  assert.equal(verdict({ alignment: { ...good.alignment, clips: [{ ...clips[0]!, sync: { ...clips[0]!.sync!, offsetFrames: 2.5 } }] } }, { alignment: [] }).qualified, false);
  assert.equal(verdict({ alignment: { ...good.alignment, clips: [{ ...clips[0]!, audioSamples: 49_999 }] } }, { alignment: [] }).qualified, false);
  assert.equal(verdict({ alignment: { ...good.alignment, clips: [{ ...clips[0]!, framePtsMs: clips[0]!.framePtsMs.map((v, i) => v + (i === 7 ? 5 : 0)) }] } }, { alignment: [] }).qualified, false);
  assert.equal(verdict({ alignment: { ...good.alignment, clips: [{ ...clips[0]!, sync: null }] } }, { alignment: [] }).qualified, false);
  assert.equal(verdict({ alignment: { ...good.alignment, audioShiftControl: { ...good.alignment.audioShiftControl, measured: null } } }).qualified, false);
  assert.equal(verdict({ alignment: { ...good.alignment, audioShiftControl: { ...good.alignment.audioShiftControl, measured: { ...good.alignment.audioShiftControl.measured!, offsetFrames: 0.1 } } } }).qualified, false);
  const tampered = [{ ...clips[0]!, audioWindowDigest: digestOf(6) }];
  assert.equal(verdict({}, { alignment: tampered }).qualified, false, "an alignment record that changes after reload fails");
});

test("the LTX route cannot start without an interpreter, a checkpoint copy or the decoders, and says exactly what is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1560-"));
  try {
    // Real mp4 files are not needed to reach these refusals: admission passes on facts, then the environment is checked.
    const base = await mkdtemp(join(root, "c-"));
    const makeClip = async (id: string, split: "train" | "heldout", byte: number) => {
      const path = join(base, `${id}.mp4`);
      await writeFile(path, Buffer.from([byte, 1, 2, 3]));
      const { createHash } = await import("node:crypto");
      return { ...ltxClip(0, split, { id, sha256: createHash("sha256").update(await readFile(path)).digest("hex") }), path };
    };
    const request = temporalAdapterRequestPlanSchema.parse({
      route: { checkpointId: LTX_CHECKPOINT_ID, backend: LTX_MPS_BACKEND },
      target: "local",
      clips: [await makeClip("train-0", "train", 1), await makeClip("train-1", "train", 2), await makeClip("held-0", "heldout", 3)],
      encoders: { video: "ltx-video-vae", audio: null, text: "t5-xxl" },
      hyperparameters: { rank: 16, steps: 10, batchSize: 2, learningRate: 0.0002 },
    });
    const build = (environment: { python: string; modelDirectory: string } | undefined, toolDirectories?: string[]) =>
      new TemporalAdapterQualificationV153Row1560({
        trainingRoot: join(root, "training"),
        script: SCRIPT,
        python: async () => {
          throw new Error("the MLX interpreter must not be used for the LTX route");
        },
        env: { HOME: root },
        startProcess: startTrainingProcess,
        now: () => 1,
        platform: () => ({ os: "darwin", arch: "arm64", memoryBytes: 64 * 2 ** 30, freeDiskBytes: async () => 50 * 2 ** 30 }),
        checkpointRoute: { script: SCRIPT, environment: async () => environment, ...(toolDirectories ? { toolDirectories } : {}) },
      });
    const codesOf = async (svc: TemporalAdapterQualificationV153Row1560) => (await svc.qualify(request, new AbortController().signal)).admission.issues.map((issue) => issue.code);
    assert.ok((await codesOf(build(undefined))).includes("interpreter-missing"));
    assert.ok((await codesOf(build({ python: join(root, "no-python"), modelDirectory: root }))).includes("interpreter-missing"));
    const fakePython = join(root, "python-stub");
    await writeFile(fakePython, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    assert.ok((await codesOf(build({ python: fakePython, modelDirectory: join(root, "absent") }))).includes("checkpoint-missing"));
    assert.ok((await codesOf(build({ python: fakePython, modelDirectory: root }, [join(root, "no-tools")]))).includes("decoder-missing"));
    await assert.rejects(readFile(join(root, "training", "temporal")), /ENOENT|EISDIR/u, "no job directory is created for a refused start");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- real LTX-Video qualification (opt-in: needs the weights, ffmpeg and a PyTorch Python)

const LTX_PYTHON = process.env.ORVLET_LTX_TORCH_PYTHON;
const LTX_DIR = process.env.ORVLET_LTX_MODEL_DIR ?? join(process.env.HOME ?? "", ".orvlet", "models", ltxRoute.checkpoint!.directoryName);
const LTX_SCRIPT = join(import.meta.dirname, "../packages/desktop/native/train-worker/orvlet_ltx_adapter.py");
const ltxSkip = LTX_PYTHON && existsSync(LTX_PYTHON) && existsSync(join(LTX_DIR, "transformer", "diffusion_pytorch_model.safetensors")) && existsSync("/opt/homebrew/bin/ffmpeg")
  ? false
  : "Set ORVLET_LTX_TORCH_PYTHON (PyTorch, Diffusers, PEFT) and place the pinned LTX-Video 0.9.1 copy at ORVLET_LTX_MODEL_DIR.";

async function ltxClips(root: string, seed: number, train: number, heldout: number) {
  execFileSync(LTX_PYTHON!, ["-I", LTX_SCRIPT, "synthesize", join(root, "clips"), String(seed), String(train), String(heldout)], { stdio: "pipe" });
  return (JSON.parse(await readFile(join(root, "clips", "manifest.json"), "utf8")) as { clips: (TemporalClip & { path: string })[] }).clips;
}

test("the worker measures real mp4 container alignment and refuses audio that is not the clip's own", { skip: ltxSkip }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1560-ltx-"));
  try {
    const clips = await ltxClips(root, 41, 2, 1);
    const job = join(root, "inspect.json");
    await writeFile(job, JSON.stringify({ protocol: 1, clips }));
    const stdout = execFileSync(LTX_PYTHON!, ["-I", LTX_SCRIPT, "inspect", job], { stdio: ["ignore", "pipe", "pipe"] }).toString();
    const inspected = JSON.parse(stdout.trim().split("\n").pop()!) as { records: { framePtsMs: number[]; audioSamples: number; sync: { offsetFrames: number } }[] };
    assert.equal(inspected.records.length, 3);
    for (const record of inspected.records) {
      assert.equal(record.audioSamples, 50_000);
      assert.ok(Math.abs(record.sync.offsetFrames) < 0.5);
      assert.ok(Math.abs(record.framePtsMs[24]! - 1000) < 1);
    }
    // A manifest that lies about the frame rate, the size or the audio is refused from the container itself.
    const refused = (patch: object) => {
      const path = join(root, "lie.json");
      return writeFile(path, JSON.stringify({ protocol: 1, clips: [{ ...clips[0], ...patch }] })).then(() => {
        try {
          execFileSync(LTX_PYTHON!, ["-I", LTX_SCRIPT, "inspect", path], { stdio: "pipe" });
          return "";
        } catch (error) {
          return String((error as { stderr?: Buffer }).stderr ?? "");
        }
      });
    };
    assert.match(await refused({ fps: 30 }), /not the declared 30 fps/u);
    assert.match(await refused({ width: 160 }), /not the declared 160x128/u);
    assert.match(await refused({ frames: 17 }), /decoded 25\.00 frames, not the declared 17/u);
    assert.match(await refused({ audio: { sampleRate: 48_000, samples: 49_000 } }), /declares 49000 audio samples/u);
    assert.match(await refused({ sha256: digestOf(7) }), /changed since it was admitted/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the worker refuses any checkpoint file that is not the pinned one", { skip: ltxSkip }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1560-ltx-"));
  try {
    const clips = await ltxClips(root, 42, 2, 1);
    const files = ltxRoute.checkpoint!.files.filter((file) => file.path === "model_index.json" || file.path === "transformer/config.json").map((file) => ({ ...file }));
    const job = join(root, "job.json");
    const run = (expected: { path: string; sha256: string }[]) => {
      return writeFile(job, JSON.stringify({ protocol: 1, clips, outDir: root, seed: 0, rank: 4, steps: 1, learningRate: 0.0001, batchSize: 1, modelDir: LTX_DIR, expectedFiles: expected })).then(() => {
        try {
          execFileSync(LTX_PYTHON!, ["-I", LTX_SCRIPT, "qualify", job], { stdio: "pipe" });
          return "";
        } catch (error) {
          return String((error as { stderr?: Buffer }).stderr ?? "");
        }
      });
    };
    assert.match(await run([{ path: "model_index.json", sha256: digestOf(1) }]), /not the pinned .*not the qualified checkpoint/su);
    assert.match(await run([{ path: "../escape.txt", sha256: digestOf(1) }]), /was not found in the model directory/u);
    assert.match(await run(files), /does not name the transformer weights/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("real LTX-Video 0.9.1 LoRA qualifies on held-out mp4 clips, reloads in a separate process and keeps A/V alignment", { skip: ltxSkip, timeout: 40 * 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1560-ltx-"));
  try {
    const clips = await ltxClips(root, 7, 24, 8);
    const svc = new TemporalAdapterQualificationV153Row1560({
      trainingRoot: join(root, "training"),
      script: SCRIPT,
      python: async () => {
        throw new Error("unused");
      },
      env: { HOME: root },
      startProcess: startTrainingProcess,
      now: () => 1_700_000_000_000,
      platform: () => ({ os: "darwin", arch: "arm64", memoryBytes: 64 * 2 ** 30, freeDiskBytes: async () => 50 * 2 ** 30 }),
      checkpointRoute: { script: LTX_SCRIPT, environment: async () => ({ python: LTX_PYTHON!, modelDirectory: LTX_DIR }), timeoutMs: 35 * 60_000 },
    });
    const request = temporalAdapterRequestPlanSchema.parse({
      route: { checkpointId: LTX_CHECKPOINT_ID, backend: LTX_MPS_BACKEND },
      target: "local",
      clips,
      encoders: { video: "ltx-video-vae", audio: null, text: "t5-xxl" },
      hyperparameters: { rank: 16, steps: 150, batchSize: 4, learningRate: 0.0002 },
      seed: 7,
    });
    const outcome = await svc.qualify(request, new AbortController().signal);
    assert.equal(outcome.admission.admitted, true, JSON.stringify(outcome.admission.issues));
    const record = outcome.record as import("../packages/shared/src/train-and-export/index.ts").TemporalCheckpointQualificationRecord;
    assert.equal(record.verdict.qualified, true, record.verdict.failures.join("; "));
    assert.equal(record.checkpoint.revision, ltxRoute.checkpoint!.revision);
    assert.ok(record.report.heldout.adapterLoss < record.report.heldout.baseLoss * 0.9);
    assert.ok(record.report.controls.reversedFramesAdapterLoss > record.report.heldout.adapterLoss * 1.05);
    assert.ok(record.report.controls.mismatchedTextAdapterLoss > record.report.heldout.adapterLoss * 1.05);
    assert.equal(record.independentReload.matchesReport, true);
    assert.equal(record.report.baseParametersUnchanged, true);
    assert.equal(record.report.heldoutClips, 8);
    assert.equal(record.report.device, "mps");
    const saved = JSON.parse(await readFile(join(record.directory, "qualification.json"), "utf8"));
    assert.equal(saved.verdict.qualified, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
