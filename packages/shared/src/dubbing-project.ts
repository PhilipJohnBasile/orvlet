/**
 * Timed multi-speaker dubbing projects (specs/timed-dialogue-dubbing.md, row 1569): the project model,
 * its validation and consent refusals, the timing-fit planner, a PCM16 WAV codec and the background-
 * preserving mix with its measurements. Pure: callers synthesize, read and write files.
 */
import { z } from "zod";
export * from "./dubbing-audio.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const id = z.string().regex(ID);
const ms = z.number().int().min(0).max(36_000_000);

/** One timed speaker turn on the source timeline. */
export const dubbingSegmentSchema = z
  .object({
    id,
    speakerId: id,
    startMs: ms,
    endMs: ms,
    /** The source-language words, kept for the transcript; never synthesized. */
    sourceText: z.string().max(4096).optional(),
    /** The words the voice speaks. */
    text: z.string().trim().min(1).max(4096),
    /** Speed relative to the voice's normal pace (0.25-2). */
    speed: z.number().min(0.25).max(2).optional(),
    /** Semitones, -12 to 12. */
    pitch: z.number().min(-12).max(12).optional(),
    /** Neural voices only. */
    emotion: z.string().min(1).max(32).optional(),
  })
  .strict();
export type DubbingSegment = z.infer<typeof dubbingSegmentSchema>;

export const dubbingConsentSchema = z
  .object({
    /** The person whose voice or likeness is dubbed, or the user for a synthetic voice they chose. */
    subject: z.string().trim().min(1).max(200),
    statement: z.string().trim().min(8).max(1000),
    confirmedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type DubbingConsent = z.infer<typeof dubbingConsentSchema>;

export const dubbingVoiceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("system"), voiceId: z.string().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("neural"), voiceId: z.string().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("cloned"), referenceFile: z.string().min(1).max(512) }).strict(),
]);
export type DubbingVoice = z.infer<typeof dubbingVoiceSchema>;

export const dubbingSpeakerSchema = z
  .object({
    id,
    label: z.string().trim().min(1).max(100),
    voice: dubbingVoiceSchema,
    consent: dubbingConsentSchema.optional(),
  })
  .strict();
export type DubbingSpeaker = z.infer<typeof dubbingSpeakerSchema>;

export const dubbingBackgroundSchema = z
  .object({
    mode: z.enum(["stem", "duck", "mute"]),
    duckDb: z.number().min(1).max(60).default(18),
    fadeMs: z.number().int().min(0).max(2000).default(80),
  })
  .strict();
export type DubbingBackground = z.infer<typeof dubbingBackgroundSchema>;

export const dubbingProjectSchema = z
  .object({
    version: z.literal(1),
    id,
    title: z.string().trim().min(1).max(200),
    createdAt: z.string().datetime({ offset: true }),
    source: z
      .object({
        fileName: z.string().min(1).max(256),
        durationMs: ms,
        sampleRate: z.number().int().min(8000).max(192_000),
        language: z.string().max(35).optional(),
        /** Confirms the user may adapt this recording. */
        rightsStatement: z.string().trim().min(8).max(1000),
      })
      .strict(),
    targetLanguage: z.string().min(2).max(35),
    speakers: z.array(dubbingSpeakerSchema).min(1).max(20),
    segments: z.array(dubbingSegmentSchema).min(1).max(2000),
    background: dubbingBackgroundSchema,
  })
  .strict();
export type DubbingProject = z.infer<typeof dubbingProjectSchema>;

export type ProjectIssueCode =
  | "schema"
  | "unknown_speaker"
  | "duplicate_id"
  | "bad_span"
  | "outside_clip"
  | "same_speaker_overlap"
  | "consent_required"
  | "control_unavailable"
  | "sample_rate"
  | "stem_mismatch";
export interface ProjectIssue {
  readonly code: ProjectIssueCode;
  readonly message: string;
  readonly segmentId?: string;
  readonly speakerId?: string;
}

/** Validates a project; an empty list means it may render. Unknown input yields a `schema` issue. */
export function validateDubbingProject(input: unknown): { project?: DubbingProject; issues: ProjectIssue[] } {
  const parsed = dubbingProjectSchema.safeParse(input);
  if (!parsed.success) {
    return {
      issues: parsed.error.issues.slice(0, 20).map((issue) => ({
        code: "schema" as const,
        message: `${issue.path.join(".") || "project"}: ${issue.message}`,
      })),
    };
  }
  const project = parsed.data;
  const issues: ProjectIssue[] = [];
  const speakers = new Map<string, DubbingSpeaker>();
  for (const speaker of project.speakers) {
    if (speakers.has(speaker.id)) {
      issues.push({ code: "duplicate_id", message: `Speaker id ${speaker.id} is used twice.`, speakerId: speaker.id });
    }
    speakers.set(speaker.id, speaker);
    if (speaker.voice.kind === "cloned") {
      if (!speaker.consent) {
        issues.push({
          code: "consent_required",
          message: `Speaker ${speaker.label} uses a cloned voice. Record the consent of the person whose voice it is before it can render.`,
          speakerId: speaker.id,
        });
      }
    }
  }
  const seen = new Set<string>();
  for (const segment of project.segments) {
    if (seen.has(segment.id)) {
      issues.push({ code: "duplicate_id", message: `Segment id ${segment.id} is used twice.`, segmentId: segment.id });
    }
    seen.add(segment.id);
    const speaker = speakers.get(segment.speakerId);
    if (!speaker) {
      issues.push({
        code: "unknown_speaker",
        message: `Segment ${segment.id} names speaker ${segment.speakerId}, which the project does not define.`,
        segmentId: segment.id,
      });
    } else if (segment.emotion !== undefined && segment.emotion !== "neutral" && speaker.voice.kind !== "neural") {
      issues.push({
        code: "control_unavailable",
        message: `Emotion is available only for neural voices; ${speaker.label} uses a ${speaker.voice.kind} voice.`,
        segmentId: segment.id,
      });
    }
    if (segment.endMs <= segment.startMs) {
      issues.push({ code: "bad_span", message: `Segment ${segment.id} must end after it starts.`, segmentId: segment.id });
    } else if (segment.endMs > project.source.durationMs) {
      issues.push({
        code: "outside_clip",
        message: `Segment ${segment.id} ends at ${segment.endMs} ms, after the ${project.source.durationMs} ms clip.`,
        segmentId: segment.id,
      });
    }
  }
  const bySpeaker = new Map<string, DubbingSegment[]>();
  for (const segment of project.segments) {
    if (segment.endMs <= segment.startMs) continue;
    bySpeaker.set(segment.speakerId, [...(bySpeaker.get(segment.speakerId) ?? []), segment]);
  }
  for (const list of bySpeaker.values()) {
    const sorted = [...list].sort((a, b) => a.startMs - b.startMs);
    for (let index = 1; index < sorted.length; index += 1) {
      const previous = sorted[index - 1]!;
      const current = sorted[index]!;
      if (current.startMs < previous.endMs) {
        issues.push({
          code: "same_speaker_overlap",
          message: `Segments ${previous.id} and ${current.id} overlap for the same speaker.`,
          segmentId: current.id,
        });
      }
    }
  }
  return issues.length === 0 ? { project, issues } : { issues };
}

/** The reasons a project cannot render with the routes this release has. Empty means renderable. */
export function renderRouteIssues(project: DubbingProject): ProjectIssue[] {
  return project.speakers.flatMap((speaker) =>
    speaker.voice.kind === "cloned"
      ? [
          {
            code: "control_unavailable" as const,
            message: `Voice cloning synthesis is not available on any route in this release; ${speaker.label} cannot render. Choose a system or neural voice.`,
            speakerId: speaker.id,
          },
        ]
      : [],
  );
}

// ----------------------------------------------------------------------------------------------------
// Timing fit

export const DUBBING_FIT_TOLERANCE_MS = 30;
export const DUBBING_MAX_SPEEDUP = 1.6;
export const DUBBING_ENGINE_MAX_SPEED = 2;

export type FitKind = "natural" | "sped_up" | "overflow";

/** The speed to try next so a measured render of `measuredMs` fits `slotMs`, or `undefined` when it already fits or cannot. */
export function nextFitSpeed(options: {
  slotMs: number;
  measuredMs: number;
  currentSpeed: number;
  baseSpeed: number;
}): number | undefined {
  const { slotMs, measuredMs, currentSpeed, baseSpeed } = options;
  if (measuredMs <= slotMs + DUBBING_FIT_TOLERANCE_MS) return undefined;
  const ceiling = Math.min(baseSpeed * DUBBING_MAX_SPEEDUP, DUBBING_ENGINE_MAX_SPEED);
  if (currentSpeed >= ceiling - 1e-6) return undefined;
  // Speech duration scales roughly with 1/speed; aim 4% under the slot to absorb rounding.
  const wanted = currentSpeed * (measuredMs / (slotMs * 0.96));
  return Math.min(ceiling, Math.max(currentSpeed * 1.02, Math.round(wanted * 1000) / 1000));
}

export function classifyFit(options: { slotMs: number; actualMs: number; baseSpeed: number; usedSpeed: number }): FitKind {
  if (options.actualMs > options.slotMs + DUBBING_FIT_TOLERANCE_MS) return "overflow";
  return options.usedSpeed > options.baseSpeed + 1e-6 ? "sped_up" : "natural";
}

// ----------------------------------------------------------------------------------------------------
// Aligned transcript

export interface RenderedSegment {
  readonly segmentId: string;
  readonly speakerId: string;
  readonly slotStartMs: number;
  readonly slotEndMs: number;
  /** Measured spans of the generated speech on the project timeline. */
  readonly actualStartMs: number;
  readonly actualEndMs: number;
  readonly fit: FitKind;
  readonly overflowMs: number;
  readonly speed: number;
  readonly renderKey: string;
  readonly text: string;
  readonly sourceText?: string;
}

function srtTime(valueMs: number): string {
  const total = Math.max(0, Math.round(valueMs));
  const pad = (value: number, width: number) => String(value).padStart(width, "0");
  return `${pad(Math.floor(total / 3_600_000), 2)}:${pad(Math.floor(total / 60_000) % 60, 2)}:${pad(Math.floor(total / 1000) % 60, 2)},${pad(total % 1000, 3)}`;
}

/** An SRT file of the aligned dub, one cue per segment, prefixed with the speaker's label. */
export function buildSrt(project: DubbingProject, rendered: readonly RenderedSegment[]): string {
  const labels = new Map(project.speakers.map((speaker) => [speaker.id, speaker.label]));
  return [...rendered]
    .sort((a, b) => a.actualStartMs - b.actualStartMs)
    .map(
      (segment, index) =>
        `${index + 1}\n${srtTime(segment.actualStartMs)} --> ${srtTime(segment.actualEndMs)}\n${labels.get(segment.speakerId) ?? segment.speakerId}: ${segment.text}\n`,
    )
    .join("\n");
}

/** Speaker turns (for example from the engine's diarization) become empty-text segment stubs. */
export function segmentsFromSpeakerTurns(
  turns: readonly { speaker: string; startMs: number; endMs: number }[],
  mapping: Readonly<Record<string, string>>,
  texts: readonly string[],
): { segments: DubbingSegment[]; unmapped: string[] } {
  const unmapped = new Set<string>();
  const segments: DubbingSegment[] = [];
  [...turns]
    .sort((a, b) => a.startMs - b.startMs)
    .forEach((turn, index) => {
      const speakerId = mapping[turn.speaker];
      if (!speakerId) {
        unmapped.add(turn.speaker);
        return;
      }
      const text = texts[index]?.trim();
      if (!text) return;
      segments.push({ id: `s${String(index + 1).padStart(3, "0")}`, speakerId, startMs: turn.startMs, endMs: turn.endMs, text });
    });
  return { segments, unmapped: [...unmapped] };
}
