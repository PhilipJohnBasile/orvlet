import { z } from "zod";
import { temporalAdapterPlanSchema, temporalClipSchema } from "./temporalAdapterV153Row1560.js";

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const finiteNumber = z.number().finite();
export const temporalQualificationReportSchema = z
  .object({
    format: z.literal("orvlet.temporal-adapter-qualification"),
    version: z.literal(1),
    route: z.string(),
    baseSHA256: digest,
    adapterSHA256: digest,
    trainClips: z.number().int().positive(),
    heldoutClips: z.number().int().positive(),
    frames: z.number().int().positive(),
    fps: z.number().int().positive(),
    rank: z.number().int().positive(),
    steps: z.number().int().positive(),
    finalTrainLoss: finiteNumber,
    heldout: z
      .object({
        baseLoss: finiteNumber,
        adapterLoss: finiteNumber,
        zeroInitAdapterLoss: finiteNumber,
        improvement: finiteNumber,
        perFrameBase: z.array(finiteNumber).min(1),
        perFrameAdapter: z.array(finiteNumber).min(1),
      })
      .strict(),
    alignment: z
      .object({
        alignedAudioLoss: finiteNumber,
        audioShiftedByThreeFramesLoss: finiteNumber,
        reversedFrameTimesLoss: finiteNumber,
        audioSamplesPerFrame: z.number().int().positive(),
      })
      .strict(),
    reload: z
      .object({ adapterLoss: finiteNumber, baseLoss: finiteNumber, perFrameAdapter: z.array(finiteNumber).min(1), adapterChangesOutput: z.boolean() })
      .strict(),
    baseParametersUnchanged: z.boolean(),
    trainableParameters: z.number().int().positive(),
    frozenParameters: z.number().int().positive(),
    device: z.string(),
    seconds: finiteNumber,
  })
  .strict();
export type TemporalQualificationReport = z.infer<typeof temporalQualificationReportSchema>;

/** Minimum held-out improvement and alignment margins a qualification must show to count. */
export const TEMPORAL_QUALIFICATION_THRESHOLDS = {
  minHeldoutImprovement: 0.1,
  minAlignmentDegradation: 0.05,
  maxReloadDrift: 1e-6,
} as const;

export interface TemporalQualificationVerdict {
  readonly qualified: boolean;
  readonly failures: readonly string[];
}

/** Judges a worker report independently of the worker's own claims. */
export function judgeTemporalQualification(report: TemporalQualificationReport): TemporalQualificationVerdict {
  const failures: string[] = [];
  const t = TEMPORAL_QUALIFICATION_THRESHOLDS;
  if (report.heldout.baseLoss <= 0) failures.push("The base held-out loss is not positive.");
  const improvement = (report.heldout.baseLoss - report.heldout.adapterLoss) / report.heldout.baseLoss;
  if (!(improvement >= t.minHeldoutImprovement)) {
    failures.push(`Held-out loss improved ${(improvement * 100).toFixed(1)}%, below the required ${(t.minHeldoutImprovement * 100).toFixed(0)}%.`);
  }
  if (Math.abs(report.heldout.zeroInitAdapterLoss - report.heldout.baseLoss) > 1e-7) {
    failures.push("A zero-initialized adapter changed the base output.");
  }
  const a = report.alignment;
  if (!(a.audioShiftedByThreeFramesLoss >= a.alignedAudioLoss * (1 + t.minAlignmentDegradation))) {
    failures.push("Shifting the audio by three frames did not worsen held-out loss, so audio alignment was not shown to matter.");
  }
  if (!(a.reversedFrameTimesLoss >= a.alignedAudioLoss * (1 + t.minAlignmentDegradation))) {
    failures.push("Reversing frame times did not worsen held-out loss, so temporal conditioning was not shown to matter.");
  }
  if (Math.abs(report.reload.adapterLoss - report.heldout.adapterLoss) > t.maxReloadDrift) {
    failures.push("The reloaded adapter's held-out loss differs from the trained adapter's.");
  }
  if (report.reload.perFrameAdapter.length !== report.heldout.perFrameAdapter.length ||
    report.reload.perFrameAdapter.some((value, index) => Math.abs(value - (report.heldout.perFrameAdapter[index] ?? Number.NaN)) > t.maxReloadDrift)) {
    failures.push("The reloaded adapter's per-frame losses differ from the trained adapter's.");
  }
  if (!report.reload.adapterChangesOutput) failures.push("The reloaded adapter does not change the base output.");
  if (!report.baseParametersUnchanged) failures.push("Frozen base parameters changed during adapter training.");
  return { qualified: failures.length === 0, failures };
}

/** The renderer's request plan: clips carry their absolute path; Main fills the platform facts. */
export const temporalAdapterRequestPlanSchema = z
  .object({
    route: temporalAdapterPlanSchema.shape.route,
    target: temporalAdapterPlanSchema.shape.target,
    clips: z
      .array(temporalClipSchema.extend({ path: z.string().min(1).max(4096).startsWith("/") }).strict())
      .min(1)
      .max(5_000),
    encoders: temporalAdapterPlanSchema.shape.encoders,
    hyperparameters: temporalAdapterPlanSchema.shape.hyperparameters,
    seed: z.number().int().min(0).max(2 ** 31 - 1).default(0),
  })
  .strict();
export type TemporalAdapterRequestPlan = z.infer<typeof temporalAdapterRequestPlanSchema>;

export interface TemporalQualificationRecord {
  readonly format: "orvlet.temporal-adapter-qualification-record";
  readonly version: 1;
  readonly id: string;
  readonly createdAt: number;
  readonly route: { readonly checkpointId: string; readonly backend: string };
  readonly verdict: TemporalQualificationVerdict;
  readonly report: TemporalQualificationReport;
  readonly independentReload: { readonly adapterLoss: number; readonly matchesReport: boolean };
  readonly directory: string;
}

export const TEMPORAL_MANIFEST_MAX_BYTES = 8 * 1024 * 1024;
/** A clip manifest file: `{ "clips": [ {...clip, "path": "/absolute/file"} ] }`. */
export const temporalClipManifestSchema = z
  .object({ clips: temporalAdapterRequestPlanSchema.shape.clips })
  .strict();
export type TemporalClipManifest = z.infer<typeof temporalClipManifestSchema>;

// ---------------------------------------------------------------- exact public checkpoint route (LTX-Video on MPS)

const syncSchema = z
  .object({ flashFrame: z.number().int().nonnegative(), audioOnsetSample: z.number().int().nonnegative(), beepFrame: z.number().finite(), offsetFrames: z.number().finite() })
  .strict();
export const temporalClipAlignmentRecordSchema = z
  .object({
    id: z.string(),
    frames: z.number().int().positive(),
    fps: z.number().int().positive(),
    framePtsMs: z.array(finiteNumber).min(1),
    audioSamples: z.number().int().nonnegative().nullable(),
    audioSamplesPerFrame: z.number().int().positive().nullable(),
    audioWindowDigest: digest.nullable(),
    sync: syncSchema.nullable(),
  })
  .strict();
export type TemporalClipAlignmentRecord = z.infer<typeof temporalClipAlignmentRecordSchema>;

export const temporalCheckpointQualificationReportSchema = z
  .object({
    format: z.literal("orvlet.temporal-checkpoint-adapter-qualification"),
    version: z.literal(1),
    route: z.string(),
    transformerSHA256: digest,
    adapterSHA256: digest,
    trainClips: z.number().int().positive(),
    heldoutClips: z.number().int().positive(),
    frames: z.number().int().positive(),
    latentGrid: z.tuple([z.number().int().positive(), z.number().int().positive(), z.number().int().positive()]),
    fps: z.number().int().positive(),
    rank: z.number().int().positive(),
    steps: z.number().int().positive(),
    batchSize: z.number().int().positive(),
    finalTrainLoss: finiteNumber,
    heldout: z
      .object({
        baseLoss: finiteNumber,
        adapterLoss: finiteNumber,
        zeroInitAdapterLoss: finiteNumber,
        improvement: finiteNumber,
        perFrameBase: z.array(finiteNumber).min(1),
        perFrameAdapter: z.array(finiteNumber).min(1),
      })
      .strict(),
    controls: z
      .object({
        reversedFramesAdapterLoss: finiteNumber,
        reversedFramesBaseLoss: finiteNumber,
        mismatchedTextAdapterLoss: finiteNumber,
        mismatchedTextBaseLoss: finiteNumber,
        perSigma: z
          .object({
            sigmas: z.array(finiteNumber).min(1),
            base: z.array(finiteNumber).min(1),
            adapter: z.array(finiteNumber).min(1),
            reversedBase: z.array(finiteNumber).min(1),
            reversedAdapter: z.array(finiteNumber).min(1),
            mismatchedTextBase: z.array(finiteNumber).min(1),
            mismatchedTextAdapter: z.array(finiteNumber).min(1),
          })
          .strict(),
      })
      .strict(),
    alignment: z
      .object({
        clips: z.array(temporalClipAlignmentRecordSchema).min(1),
        audioShiftControl: z.object({ clipId: z.string(), shiftFrames: z.number().int().positive(), measured: syncSchema.nullable() }).strict(),
      })
      .strict(),
    reload: z.object({ adapterLoss: finiteNumber, perFrameAdapter: z.array(finiteNumber).min(1), adapterChangesOutput: z.boolean() }).strict(),
    baseParametersUnchanged: z.boolean(),
    trainableParameters: z.number().int().positive(),
    frozenParameters: z.number().int().positive(),
    device: z.string(),
    torch: z.string(),
    seconds: finiteNumber,
  })
  .strict();
export type TemporalCheckpointQualificationReport = z.infer<typeof temporalCheckpointQualificationReportSchema>;

/** What the exact-checkpoint route must show; fixed before the real run and never tuned per result. */
export const TEMPORAL_CHECKPOINT_THRESHOLDS = {
  minHeldoutImprovement: 0.1,
  minControlDegradation: 0.05,
  maxRelativeReloadDrift: 1e-5,
  maxSyncOffsetFrames: 1,
  maxFrameTimeErrorMs: 1,
} as const;

export interface TemporalCheckpointPinFacts {
  readonly transformerSha256: string;
}

export interface TemporalCheckpointReloadFacts {
  readonly adapterLoss: number;
  readonly perFrameAdapter: readonly number[];
  readonly alignment: readonly TemporalClipAlignmentRecord[];
}

const relativeDrift = (a: number, b: number) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-12);

/**
 * Judges the worker's report and the independent reload by the shared rules, independent of the worker's own claims.
 * `reload` is what a separate process measured; its alignment records must equal the trained process's for the held-out clips.
 */
export function judgeTemporalCheckpointQualification(
  report: TemporalCheckpointQualificationReport,
  pin: TemporalCheckpointPinFacts,
  reload: TemporalCheckpointReloadFacts,
): TemporalQualificationVerdict {
  const failures: string[] = [];
  const t = TEMPORAL_CHECKPOINT_THRESHOLDS;
  if (report.transformerSHA256 !== pin.transformerSha256) failures.push("The trained transformer is not the pinned checkpoint file.");
  const h = report.heldout;
  if (h.baseLoss <= 0) failures.push("The base held-out loss is not positive.");
  const improvement = (h.baseLoss - h.adapterLoss) / h.baseLoss;
  if (!(improvement >= t.minHeldoutImprovement)) {
    failures.push(`Held-out loss improved ${(improvement * 100).toFixed(1)}%, below the required ${(t.minHeldoutImprovement * 100).toFixed(0)}%.`);
  }
  if (relativeDrift(h.zeroInitAdapterLoss, h.baseLoss) > 1e-6) failures.push("A zero-initialized adapter changed the base output.");
  const degraded = (control: number) => control >= h.adapterLoss * (1 + t.minControlDegradation);
  if (!degraded(report.controls.reversedFramesAdapterLoss)) {
    failures.push("Reversing the clips' frame order did not worsen held-out loss, so temporal conditioning was not shown to matter.");
  }
  if (!degraded(report.controls.mismatchedTextAdapterLoss)) {
    failures.push("Naming the wrong subject in the caption did not worsen held-out loss, so text conditioning was not shown to matter.");
  }
  if (report.reload.perFrameAdapter.length !== h.perFrameAdapter.length) failures.push("The per-frame loss lists differ in length.");
  if (relativeDrift(reload.adapterLoss, h.adapterLoss) > t.maxRelativeReloadDrift) {
    failures.push("The independently reloaded adapter's held-out loss differs from the trained adapter's.");
  }
  if (reload.perFrameAdapter.length !== h.perFrameAdapter.length ||
    reload.perFrameAdapter.some((value, index) => relativeDrift(value, h.perFrameAdapter[index] ?? Number.NaN) > t.maxRelativeReloadDrift)) {
    failures.push("The independently reloaded adapter's per-frame losses differ from the trained adapter's.");
  }
  if (!report.reload.adapterChangesOutput) failures.push("The adapter does not change the base output.");
  if (!report.baseParametersUnchanged) failures.push("Frozen base parameters changed during adapter training.");

  let measured = 0;
  for (const clip of report.alignment.clips) {
    const worstTime = Math.max(...clip.framePtsMs.map((value, index) => Math.abs(value - (index * 1000) / clip.fps)));
    if (clip.framePtsMs.length !== clip.frames || worstTime > t.maxFrameTimeErrorMs) {
      failures.push(`Clip ${clip.id} frame times do not follow ${clip.fps} fps.`);
    }
    if (clip.audioSamples !== null) {
      const perFrame = clip.audioSamplesPerFrame ?? 0;
      if (perFrame <= 0 || clip.audioSamples !== perFrame * clip.frames) failures.push(`Clip ${clip.id} audio is not aligned to its frames.`);
    }
    if (clip.sync) {
      measured += 1;
      if (Math.abs(clip.sync.offsetFrames) > t.maxSyncOffsetFrames) failures.push(`Clip ${clip.id} audio is ${clip.sync.offsetFrames.toFixed(2)} frames out of sync.`);
    }
  }
  if (measured === 0) failures.push("No clip had a measurable audio/video sync marker, so audio alignment was not shown.");
  const control = report.alignment.audioShiftControl;
  if (!control.measured || Math.abs(control.measured.offsetFrames - control.shiftFrames) > t.maxSyncOffsetFrames) {
    failures.push("The deliberately shifted audio control was not measured as shifted, so the sync check is not shown to detect misalignment.");
  }
  const trained = new Map(report.alignment.clips.map((clip) => [clip.id, clip]));
  if (reload.alignment.length === 0) failures.push("The reload process retained no alignment records.");
  for (const clip of reload.alignment) {
    const before = trained.get(clip.id);
    if (!before || JSON.stringify(before) !== JSON.stringify(clip)) failures.push(`Clip ${clip.id} alignment record changed after reload.`);
  }
  return { qualified: failures.length === 0, failures };
}

export interface TemporalCheckpointQualificationRecord {
  readonly format: "orvlet.temporal-checkpoint-adapter-qualification-record";
  readonly version: 1;
  readonly id: string;
  readonly createdAt: number;
  readonly route: { readonly checkpointId: string; readonly backend: string };
  readonly checkpoint: { readonly revision: string; readonly transformerSha256: string; readonly directory: string };
  readonly verdict: TemporalQualificationVerdict;
  readonly report: TemporalCheckpointQualificationReport;
  readonly independentReload: { readonly adapterLoss: number; readonly matchesReport: boolean };
  readonly directory: string;
}
