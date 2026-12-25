import { z } from "zod";
import { audioTrainingConsentSchema, werComparisonSchema, MODEL_REVISION_SOURCES, type AudioTrainingConsent } from "./audioTrainingEvidenceV153Row1558.js";

/**
 * Audio adapter training admission and provenance (row 1558, see
 * specs/audio-adapter-training-v153-row-1558.md).
 *
 * Pure rules shared by Main and tests. A manifest binds every clip to its file digest, transcript,
 * source speaker, split and rights. A route registry names exactly which training routes exist, what
 * codec/feature identity each consumes and whether its artifact can be exported as local weights.
 */
export const AUDIO_TRAINING_MANIFEST_SCHEMA = "orvlet.audio-training-manifest" as const;
export const AUDIO_TRAINING_PROVENANCE_SCHEMA = "orvlet.audio-training-provenance" as const;
export const AUDIO_TRAINING_SCHEMA_VERSION = 1 as const;

export const AUDIO_TRAINING_TASKS = ["speech-recognition", "speech-synthesis", "voice-cloning", "music-generation"] as const;
export const audioTrainingTaskSchema = z.enum(AUDIO_TRAINING_TASKS);
export type AudioTrainingTask = z.infer<typeof audioTrainingTaskSchema>;

export const AUDIO_CONTAINER_CODECS = ["wav", "flac", "mp3", "ogg"] as const;
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const identifier = z.string().min(1).max(200).regex(/^[\w.:@+-]+$/u);
const label = z.string().min(1).max(500);

/** Licenses an owner may attest for training. Anything else is rejected rather than guessed. */
export const AUDIO_TRAINING_LICENSES = ["CC0-1.0", "CC-BY-4.0", "CC-BY-SA-4.0", "Apache-2.0", "MIT", "public-domain", "owner-contract"] as const;
export const audioTrainingLicenseSchema = z.enum(AUDIO_TRAINING_LICENSES);

export const audioClipRightsSchema = z
  .object({
    license: audioTrainingLicenseSchema,
    rightsHolder: label,
    sourceUrl: z.string().url().max(2048).optional(),
    /**
     * `not-a-voice-clone` is only valid for recognition training. Synthesis and cloning require a
     * recorded consent from the person whose voice is learned.
     */
    voiceConsent: z.enum(["not-a-voice-clone", "speaker-consent-recorded", "none"]),
    consentReference: label.optional(),
  })
  .strict();

export const audioClipTimingSchema = z
  .object({ startSec: z.number().nonnegative(), endSec: z.number().positive(), text: label })
  .strict()
  .refine((value) => value.endSec > value.startSec, "Timing ends before it starts.");

export const audioClipSchema = z
  .object({
    id: identifier,
    file: z.string().min(1).max(1024).refine((value) => !value.startsWith("/") && !value.split("/").includes(".."), "Audio files are relative paths inside the manifest folder."),
    sha256: digest,
    container: z.enum(AUDIO_CONTAINER_CODECS).or(z.string().min(1).max(40)),
    sampleRateHz: z.number().int().positive(),
    channels: z.number().int().min(1).max(8),
    durationSec: z.number().positive().max(3_600),
    transcript: z.string().max(10_000).optional(),
    lyrics: z.string().max(50_000).optional(),
    timing: z.array(audioClipTimingSchema).max(10_000).optional(),
    speakerId: identifier,
    /** Recording session, chapter, or take group; held-out data must not share one with training. */
    sessionId: identifier,
    split: z.enum(["train", "validation", "test"]),
    rights: audioClipRightsSchema,
  })
  .strict();
export type AudioClip = z.infer<typeof audioClipSchema>;

export const audioTrainingManifestSchema = z
  .object({
    schema: z.literal(AUDIO_TRAINING_MANIFEST_SCHEMA),
    version: z.literal(AUDIO_TRAINING_SCHEMA_VERSION),
    corpus: z.object({ name: label, revision: label, language: z.string().min(2).max(35).optional(), notes: z.string().max(2_000).optional() }).strict(),
    task: audioTrainingTaskSchema,
    /** Declared transform applied to every transcript before training and scoring. */
    transcriptNormalization: z.enum(["as-is", "lowercase"]),
    heldOutPolicy: z.enum(["speaker-disjoint", "session-disjoint"]),
    clips: z.array(audioClipSchema).min(1).max(100_000),
  })
  .strict();
export type AudioTrainingManifest = z.infer<typeof audioTrainingManifestSchema>;

// ---- Routes ----------------------------------------------------------------------------------

export const AUDIO_TRAINING_ROUTE_IDS = [
  "local-mlx-whisper-lora",
  "local-speech-synthesis-adapter",
  "local-music-generation-adapter",
  "external-hosted-voice-fine-tune",
] as const;
export const audioTrainingRouteIdSchema = z.enum(AUDIO_TRAINING_ROUTE_IDS);
export type AudioTrainingRouteId = z.infer<typeof audioTrainingRouteIdSchema>;

export interface AudioTrainingRouteDefinition {
  readonly id: AudioTrainingRouteId;
  readonly locality: "local" | "external";
  readonly task: AudioTrainingTask;
  /** Feature extractor / codec identity the route consumes; clips must match its sample rate. */
  readonly featureIdentity: { readonly id: string; readonly sampleRateHz: number; readonly channels: number } | null;
  readonly containers: readonly string[];
  /** Whether a trained artifact can be exported and reloaded as local weights. */
  readonly exportsLocalWeights: boolean;
  /** Null when the route is qualified; otherwise the exact reason it is not offered. */
  readonly unsupportedReason: string | null;
}

export const AUDIO_TRAINING_ROUTES: Readonly<Record<AudioTrainingRouteId, AudioTrainingRouteDefinition>> = {
  "local-mlx-whisper-lora": {
    id: "local-mlx-whisper-lora",
    locality: "local",
    task: "speech-recognition",
    featureIdentity: { id: "whisper-log-mel-80@16000", sampleRateHz: 16_000, channels: 1 },
    containers: ["wav", "flac", "mp3", "ogg"],
    exportsLocalWeights: true,
    unsupportedReason: null,
  },
  "local-speech-synthesis-adapter": {
    id: "local-speech-synthesis-adapter",
    locality: "local",
    task: "speech-synthesis",
    featureIdentity: null,
    containers: [],
    exportsLocalWeights: false,
    unsupportedReason: "No local speech-synthesis model with a verified training loop, codec binding and reload path is qualified in this build.",
  },
  "local-music-generation-adapter": {
    id: "local-music-generation-adapter",
    locality: "local",
    task: "music-generation",
    featureIdentity: null,
    containers: [],
    exportsLocalWeights: false,
    unsupportedReason: "No local music-generation model with a verified training loop, codec binding and reload path is qualified in this build.",
  },
  "external-hosted-voice-fine-tune": {
    id: "external-hosted-voice-fine-tune",
    locality: "external",
    task: "voice-cloning",
    featureIdentity: null,
    containers: [],
    exportsLocalWeights: false,
    unsupportedReason: "Hosted fine-tunes are not run by this build; a provider adapter would keep the result hosted and never as downloadable weights.",
  },
};

export const AUDIO_TRAINING_REJECTION_CODES = [
  "route-unsupported",
  "task-route-mismatch",
  "duplicate-clip-id",
  "missing-rights",
  "voice-consent-missing",
  "unsupported-container",
  "undecodable-audio",
  "incompatible-codec",
  "missing-transcript",
  "empty-training-split",
  "empty-heldout-split",
  "split-leakage",
  "hosted-weights-claim",
  "manifest-invalid",
  "audio-evidence-failed",
] as const;
export type AudioTrainingRejectionCode = (typeof AUDIO_TRAINING_REJECTION_CODES)[number];

export interface AudioTrainingRejection {
  readonly code: AudioTrainingRejectionCode;
  readonly clipId?: string;
  readonly message: string;
}

export interface AudioTrainingAdmission {
  readonly admitted: boolean;
  readonly route: AudioTrainingRouteDefinition;
  readonly rejections: readonly AudioTrainingRejection[];
  /** What the finished artifact is allowed to be called; hosted results are never local weights. */
  readonly artifactLocality: "local-weights" | "hosted-only";
}

const needsConsent = (task: AudioTrainingTask) => task === "speech-synthesis" || task === "voice-cloning";

/** Admit a manifest for a route, collecting every rejection instead of stopping at the first. */
export function admitAudioTrainingManifest(manifestInput: AudioTrainingManifest, routeId: AudioTrainingRouteId): AudioTrainingAdmission {
  const manifest = audioTrainingManifestSchema.parse(manifestInput);
  const route = AUDIO_TRAINING_ROUTES[routeId];
  const rejections: AudioTrainingRejection[] = [];
  const reject = (code: AudioTrainingRejectionCode, message: string, clipId?: string) =>
    rejections.push({ code, message, ...(clipId !== undefined ? { clipId } : {}) });
  const artifactLocality = route.locality === "local" && route.exportsLocalWeights ? "local-weights" : "hosted-only";

  if (route.unsupportedReason) reject("route-unsupported", route.unsupportedReason);
  if (route.task !== manifest.task) reject("task-route-mismatch", `Route ${route.id} trains ${route.task}, not ${manifest.task}.`);
  if (route.locality === "external" && route.exportsLocalWeights) reject("hosted-weights-claim", "A hosted route cannot present its result as downloadable local weights.");

  const seen = new Set<string>();
  for (const clip of manifest.clips) {
    if (seen.has(clip.id)) reject("duplicate-clip-id", `Clip id ${clip.id} appears twice.`, clip.id);
    seen.add(clip.id);
    if (clip.rights.license === "owner-contract" && !clip.rights.consentReference && !clip.rights.sourceUrl) {
      reject("missing-rights", "An owner-contract license needs a reference or source URL.", clip.id);
    }
    if (!needsConsent(manifest.task) && clip.rights.voiceConsent === "none") {
      reject("voice-consent-missing", "Declare not-a-voice-clone for recognition training or record the speaker's consent; \"none\" cannot be bound to the artifact.", clip.id);
    }
    if (needsConsent(manifest.task) && clip.rights.voiceConsent !== "speaker-consent-recorded") {
      reject("voice-consent-missing", `Task ${manifest.task} needs a recorded consent from the speaker.`, clip.id);
    }
    if (needsConsent(manifest.task) && clip.rights.voiceConsent === "speaker-consent-recorded" && !clip.rights.consentReference) {
      reject("voice-consent-missing", "A recorded consent needs its reference.", clip.id);
    }
    if (route.featureIdentity) {
      if (!route.containers.includes(clip.container)) {
        reject("unsupported-container", `Container ${clip.container} is not readable by route ${route.id}.`, clip.id);
      }
      if (clip.sampleRateHz !== route.featureIdentity.sampleRateHz) {
        reject("incompatible-codec", `Clip is ${clip.sampleRateHz} Hz; ${route.featureIdentity.id} needs ${route.featureIdentity.sampleRateHz} Hz without silent resampling.`, clip.id);
      }
      if (clip.channels !== route.featureIdentity.channels) {
        reject("incompatible-codec", `Clip has ${clip.channels} channels; ${route.featureIdentity.id} needs ${route.featureIdentity.channels} without silent downmixing.`, clip.id);
      }
    }
    if (manifest.task === "speech-recognition" && !clip.transcript?.trim()) reject("missing-transcript", "Recognition training needs a transcript.", clip.id);
  }

  const train = manifest.clips.filter((clip) => clip.split === "train");
  const held = manifest.clips.filter((clip) => clip.split === "test");
  if (train.length === 0) reject("empty-training-split", "The training split has no clips.");
  if (held.length === 0) reject("empty-heldout-split", "The test split has no clips; there would be nothing independent to measure.");

  const trainHashes = new Set(train.map((clip) => clip.sha256));
  const trainSessions = new Set(train.map((clip) => clip.sessionId));
  const trainSpeakers = new Set(train.map((clip) => clip.speakerId));
  const trainTexts = new Set(train.map((clip) => normaliseText(clip.transcript ?? "")).filter(Boolean));
  const leak = (clipId: string, message: string) => reject("split-leakage", message, clipId);
  for (const clip of manifest.clips.filter((candidate) => candidate.split !== "train")) {
    if (trainHashes.has(clip.sha256)) leak(clip.id, "The same audio bytes are in the training split.");
    else if (trainTexts.has(normaliseText(clip.transcript ?? ""))) leak(clip.id, "The same transcript is in the training split.");
    if (clip.split === "test") {
      if (manifest.heldOutPolicy === "speaker-disjoint" && trainSpeakers.has(clip.speakerId)) leak(clip.id, `Speaker ${clip.speakerId} is in the training split.`);
      if (manifest.heldOutPolicy === "session-disjoint" && trainSessions.has(clip.sessionId)) leak(clip.id, `Session ${clip.sessionId} is in the training split.`);
    }
  }

  return { admitted: rejections.length === 0, route, rejections, artifactLocality };
}

export function normaliseText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}']+/gu, " ")
    .trim();
}

/** Word error rate pieces for the speech-recognition route; mirrors the worker's definition. */
export function wordErrorCounts(reference: string, hypothesis: string, normalised: boolean): { errors: number; words: number } {
  const prepare = (value: string) => (normalised ? normaliseText(value) : value.trim()).split(/\s+/u).filter(Boolean);
  const ref = prepare(reference);
  const hyp = prepare(hypothesis);
  let previous = Array.from({ length: hyp.length + 1 }, (_, index) => index);
  for (let i = 1; i <= ref.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= hyp.length; j += 1) {
      current.push(Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (ref[i - 1] === hyp[j - 1] ? 0 : 1)));
    }
    previous = current;
  }
  return { errors: previous[hyp.length]!, words: ref.length };
}

// ---- Consent, comparison helpers ------------------------------------------------------------------

/**
 * Builds the consent record that provenance carries. Throws when a clip has no usable consent for the
 * task (admission rejects those first; this is the second line of defence at the artifact record).
 */
export function buildAudioTrainingConsent(manifestInput: AudioTrainingManifest, sha256: (text: string) => string): AudioTrainingConsent {
  const manifest = audioTrainingManifestSchema.parse(manifestInput);
  const requiredForTask = needsConsent(manifest.task);
  const bySpeaker = new Map<string, { consent: Set<"not-a-voice-clone" | "speaker-consent-recorded">; references: Set<string>; clips: number }>();
  const lines: string[] = [];
  let recorded = 0;
  for (const clip of manifest.clips) {
    const consent = clip.rights.voiceConsent;
    if (consent === "none") throw new Error(`Clip ${clip.id} has no voice consent.`);
    if (consent === "speaker-consent-recorded" && !clip.rights.consentReference) throw new Error(`Clip ${clip.id} records consent without a reference.`);
    if (requiredForTask && consent !== "speaker-consent-recorded") throw new Error(`Task ${manifest.task} needs a recorded consent for clip ${clip.id}.`);
    if (consent === "speaker-consent-recorded") recorded += 1;
    const entry = bySpeaker.get(clip.speakerId) ?? { consent: new Set(), references: new Set(), clips: 0 };
    entry.consent.add(consent);
    if (clip.rights.consentReference) entry.references.add(clip.rights.consentReference);
    entry.clips += 1;
    bySpeaker.set(clip.speakerId, entry);
    lines.push(`${clip.id}\t${clip.speakerId}\t${consent}\t${clip.rights.consentReference ?? ""}`);
  }
  return audioTrainingConsentSchema.parse({
    requiredForTask,
    status: recorded === 0 ? "not-applicable" : recorded === manifest.clips.length ? "recorded" : "mixed",
    speakers: [...bySpeaker.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([speakerId, entry]) => ({ speakerId, voiceConsent: [...entry.consent].sort(), consentReferences: [...entry.references].sort(), clips: entry.clips })),
    digestSha256: sha256(lines.sort().join("\n")),
  });
}

// ---- Provenance record --------------------------------------------------------------------------

const measurementSchema = z
  .object({
    clips: z.number().int().nonnegative(),
    referenceWords: z.number().int().nonnegative(),
    normalizedWer: z.number().nonnegative().nullable(),
    exactWer: z.number().nonnegative().nullable(),
  })
  .strict();
export type AudioTrainingMeasurement = z.infer<typeof measurementSchema>;

export const audioTrainingProvenanceSchema = z
  .object({
    schema: z.literal(AUDIO_TRAINING_PROVENANCE_SCHEMA),
    version: z.literal(AUDIO_TRAINING_SCHEMA_VERSION),
    createdAt: z.string().datetime(),
    route: audioTrainingRouteIdSchema,
    locality: z.enum(["local", "external"]),
    artifactLocality: z.enum(["local-weights", "hosted-only"]),
    task: audioTrainingTaskSchema,
    corpus: z.object({ name: label, revision: label, manifestSha256: digest }).strict(),
    heldOutPolicy: z.enum(["speaker-disjoint", "session-disjoint"]),
    transcriptNormalization: z.enum(["as-is", "lowercase"]),
    featureIdentity: z.object({ id: label, sampleRateHz: z.number().int().positive(), channels: z.number().int().positive() }).strict(),
    splits: z
      .record(
        z.string(),
        z
          .object({
            clips: z.number().int().nonnegative(),
            speakerIds: z.array(identifier),
            sessionIds: z.array(identifier),
            licenses: z.array(audioTrainingLicenseSchema),
            clipDigestsSha256: digest,
          })
          .strict(),
      ),
    heldOutEvidence: z
      .object({
        speakerDisjoint: z.boolean(),
        sessionDisjoint: z.boolean(),
        trainSpeakers: z.number().int().nonnegative(),
        testSpeakers: z.number().int().nonnegative(),
      })
      .strict(),
    consent: audioTrainingConsentSchema,
    model: z
      .object({
        id: label.refine((value) => !value.startsWith("/") && !value.includes("\\"), "A model id is a name, not a filesystem path."),
        revision: label,
        revisionSource: z.enum(MODEL_REVISION_SOURCES),
        weightsSha256: digest,
        tokenizerSha256: digest,
      })
      .strict(),
    adapter: z.object({ sha256: digest, configSha256: digest, rank: z.number().int().positive(), steps: z.number().int().positive(), seed: z.number().int() }).strict(),
    fused: z.object({ sha256: digest }).strict().optional(),
    measurements: z
      .object({
        base: measurementSchema,
        adapterReloaded: measurementSchema,
        fusedReloaded: measurementSchema.optional(),
      })
      .strict(),
    comparison: z.object({ normalized: werComparisonSchema, exact: werComparisonSchema }).strict(),
    limits: z.array(z.string().max(500)).max(20),
  })
  .strict();
export type AudioTrainingProvenance = z.infer<typeof audioTrainingProvenanceSchema>;

/** What Main returns to the Train tab for one audio adapter training request. */
export type AudioAdapterTrainingOutcome =
  | { readonly status: "rejected"; readonly stage: string; readonly rejections: readonly AudioTrainingRejection[] }
  | { readonly status: "failed"; readonly stage: string; readonly message: string }
  | { readonly status: "completed"; readonly outputDirectory: string; readonly provenancePath: string; readonly provenance: AudioTrainingProvenance };
