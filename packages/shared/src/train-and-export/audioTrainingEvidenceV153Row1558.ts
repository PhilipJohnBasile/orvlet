import { z } from "zod";

/**
 * Evidence pieces of the audio training provenance (row 1558, see
 * specs/audio-adapter-training-v153-row-1558.md): the model revision sources, the consent record
 * schema and the paired held-out comparison. Pure; no dependency on the manifest schema.
 */
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const identifier = z.string().min(1).max(200).regex(/^[\w.:@+-]+$/u);
const label = z.string().min(1).max(500);

export const MODEL_REVISION_SOURCES = ["huggingface-snapshot", "huggingface-download-metadata", "model-source-file", "content-digest"] as const;
export type ModelRevisionSource = (typeof MODEL_REVISION_SOURCES)[number];

export const audioTrainingConsentSchema = z
  .object({
    requiredForTask: z.boolean(),
    status: z.enum(["not-applicable", "recorded", "mixed"]),
    speakers: z
      .array(
        z
          .object({
            speakerId: identifier,
            voiceConsent: z.array(z.enum(["not-a-voice-clone", "speaker-consent-recorded"])).min(1),
            consentReferences: z.array(label),
            clips: z.number().int().positive(),
          })
          .strict(),
      )
      .min(1),
    digestSha256: digest,
  })
  .strict();
export type AudioTrainingConsent = z.infer<typeof audioTrainingConsentSchema>;

export const werComparisonSchema = z
  .object({
    referenceWords: z.number().int().nonnegative(),
    baseErrors: z.number().int().nonnegative(),
    adapterErrors: z.number().int().nonnegative(),
    baseWer: z.number().nonnegative().nullable(),
    adapterWer: z.number().nonnegative().nullable(),
    /** Adapter minus base, in WER; negative is an improvement. */
    delta: z.number().nullable(),
    ci95Low: z.number().nullable(),
    ci95High: z.number().nullable(),
    resamples: z.number().int().nonnegative(),
    seed: z.number().int(),
    /** True only when the whole 95% interval is below zero. */
    significantImprovement: z.boolean(),
  })
  .strict();
export type AudioWerComparison = z.infer<typeof werComparisonSchema>;

export interface AudioClipErrorCounts {
  readonly id: string;
  readonly referenceWords: number;
  readonly errors: number;
}

/** Deterministic 32-bit PRNG (mulberry32) so the interval is reproducible from its seed. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired clip-level bootstrap of the WER change (adapter minus base) over the same held-out clips.
 * `significantImprovement` is true only when the whole 95% interval is below zero.
 */
export function compareWerPaired(base: readonly AudioClipErrorCounts[], adapter: readonly AudioClipErrorCounts[], options: { readonly resamples?: number; readonly seed?: number } = {}): AudioWerComparison {
  const resamples = options.resamples ?? 2_000;
  const seed = options.seed ?? 1558;
  if (base.length !== adapter.length) throw new Error("Base and adapter measured different held-out clips.");
  const adapterById = new Map(adapter.map((clip) => [clip.id, clip]));
  const pairs = base.map((clip) => {
    const other = adapterById.get(clip.id);
    if (!other || other.referenceWords !== clip.referenceWords) throw new Error(`Held-out clip ${clip.id} is not measured identically for both models.`);
    return { words: clip.referenceWords, base: clip.errors, adapter: other.errors };
  });
  const total = (pick: (pair: (typeof pairs)[number]) => number) => pairs.reduce((sum, pair) => sum + pick(pair), 0);
  const referenceWords = total((pair) => pair.words);
  const baseErrors = total((pair) => pair.base);
  const adapterErrors = total((pair) => pair.adapter);
  if (referenceWords === 0) {
    return { referenceWords, baseErrors, adapterErrors, baseWer: null, adapterWer: null, delta: null, ci95Low: null, ci95High: null, resamples: 0, seed, significantImprovement: false };
  }
  const random = seededRandom(seed);
  const deltas: number[] = [];
  for (let round = 0; round < resamples; round += 1) {
    let words = 0;
    let baseSum = 0;
    let adapterSum = 0;
    for (let draw = 0; draw < pairs.length; draw += 1) {
      const pair = pairs[Math.floor(random() * pairs.length)]!;
      words += pair.words;
      baseSum += pair.base;
      adapterSum += pair.adapter;
    }
    if (words > 0) deltas.push((adapterSum - baseSum) / words);
  }
  deltas.sort((a, b) => a - b);
  const low = deltas[Math.floor(0.025 * (deltas.length - 1))] ?? null;
  const high = deltas[Math.ceil(0.975 * (deltas.length - 1))] ?? null;
  return {
    referenceWords,
    baseErrors,
    adapterErrors,
    baseWer: baseErrors / referenceWords,
    adapterWer: adapterErrors / referenceWords,
    delta: (adapterErrors - baseErrors) / referenceWords,
    ci95Low: low,
    ci95High: high,
    resamples: deltas.length,
    seed,
    significantImprovement: high !== null && high < 0,
  };
}

