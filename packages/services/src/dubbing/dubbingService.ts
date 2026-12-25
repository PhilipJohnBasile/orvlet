/**
 * Renders a dubbing project (specs/timed-dialogue-dubbing.md): synthesizes each segment through an
 * injected speech port, fits it to its slot, and mixes it over the background. Keeps no state; the
 * caller owns the project and the render cache.
 */
import {
  classifyFit,
  encodePcm16Wav,
  mixDub,
  monoOf,
  nextFitSpeed,
  parsePcm16Wav,
  pcmDurationMs,
  pcmFrames,
  renderRouteIssues,
  trimSilence,
  validateDubbingProject,
  type DubClip,
  type DubbingProject,
  type DubbingSegment,
  type MixReport,
  type Pcm,
  type ProjectIssue,
  type RenderedSegment,
} from "@orvlet/shared/dubbing-project";

/** One synthesis request; the engine's `/v1/audio/speech` in production. */
export interface DubbingSynthesisRequest {
  readonly route: "system" | "neural";
  readonly voiceId: string;
  readonly text: string;
  readonly speed: number;
  readonly pitch?: number;
  readonly emotion?: string;
  readonly signal?: AbortSignal;
}
export type DubbingSynthesize = (request: DubbingSynthesisRequest) => Promise<Uint8Array>;

export interface DubbingRenderCacheEntry {
  /** Speech with edge silence trimmed, 16-bit mono WAV. */
  readonly wav: Uint8Array;
  readonly speed: number;
  readonly durationMs: number;
  readonly fit: RenderedSegment["fit"];
  readonly overflowMs: number;
}
export type DubbingRenderCache = Map<string, DubbingRenderCacheEntry>;

export class DubbingProjectError extends Error {
  readonly issues: readonly ProjectIssue[];
  constructor(issues: readonly ProjectIssue[]) {
    super(issues.map((issue) => issue.message).join(" "));
    this.name = "DubbingProjectError";
    this.issues = issues;
  }
}

export interface DubbingRenderResult {
  readonly project: DubbingProject;
  readonly mixWav: Uint8Array;
  readonly mix: MixReport;
  readonly rendered: readonly RenderedSegment[];
  readonly segmentWavs: ReadonlyMap<string, Uint8Array>;
  /** Segments synthesized in this call (cache misses), for edit-and-rerender accounting. */
  readonly synthesizedSegmentIds: readonly string[];
  readonly reusedSegmentIds: readonly string[];
  readonly synthesisCalls: number;
}

export function segmentRenderKey(project: DubbingProject, segment: DubbingSegment): string {
  const speaker = project.speakers.find((entry) => entry.id === segment.speakerId);
  return JSON.stringify([
    speaker?.voice.kind,
    speaker?.voice.kind === "cloned" ? speaker.voice.referenceFile : speaker?.voice.voiceId,
    segment.text,
    segment.speed ?? 1,
    segment.pitch ?? 0,
    segment.emotion ?? "neutral",
    segment.endMs - segment.startMs,
  ]);
}

/** Validates and returns the project, or throws `DubbingProjectError` with every issue. */
export function admitDubbingProject(input: unknown, media: { source: Uint8Array; stem?: Uint8Array }): DubbingProject {
  const { project, issues } = validateDubbingProject(input);
  if (!project) throw new DubbingProjectError(issues);
  const extra = [...renderRouteIssues(project)];
  const source = parsePcm16Wav(media.source);
  if (source.sampleRate !== project.source.sampleRate) {
    extra.push({
      code: "sample_rate",
      message: `The source WAV is ${source.sampleRate} Hz but the project says ${project.source.sampleRate} Hz.`,
    });
  }
  if (Math.abs(pcmDurationMs(source) - project.source.durationMs) > 50) {
    extra.push({
      code: "outside_clip",
      message: `The source WAV lasts ${Math.round(pcmDurationMs(source))} ms but the project says ${project.source.durationMs} ms.`,
    });
  }
  if (project.background.mode === "stem") {
    if (!media.stem) {
      extra.push({ code: "stem_mismatch", message: "Background mode stem needs a background stem WAV." });
    } else {
      const stem = parsePcm16Wav(media.stem);
      if (stem.sampleRate !== source.sampleRate || Math.abs(pcmDurationMs(stem) - pcmDurationMs(source)) > 20) {
        extra.push({
          code: "stem_mismatch",
          message: "The background stem must have the source's sample rate and length (within 20 ms).",
        });
      }
    }
  }
  if (extra.length > 0) throw new DubbingProjectError(extra);
  return project;
}

export async function renderDubbingProject(options: {
  project: unknown;
  source: Uint8Array;
  stem?: Uint8Array;
  synthesize: DubbingSynthesize;
  cache?: DubbingRenderCache;
  signal?: AbortSignal;
}): Promise<DubbingRenderResult> {
  const project = admitDubbingProject(options.project, {
    source: options.source,
    ...(options.stem ? { stem: options.stem } : {}),
  });
  const cache: DubbingRenderCache = options.cache ?? new Map();
  const speakers = new Map(project.speakers.map((speaker) => [speaker.id, speaker]));
  const synthesized: string[] = [];
  const reused: string[] = [];
  let calls = 0;
  const segmentWavs = new Map<string, Uint8Array>();
  const clips: DubClip[] = [];
  const rendered: RenderedSegment[] = [];
  const ordered = [...project.segments].sort((a, b) => a.startMs - b.startMs);
  for (const segment of ordered) {
    if (options.signal?.aborted) throw new DOMException("Dubbing render cancelled.", "AbortError");
    const speaker = speakers.get(segment.speakerId)!;
    const voice = speaker.voice;
    if (voice.kind === "cloned") throw new DubbingProjectError(renderRouteIssues(project));
    const slotMs = segment.endMs - segment.startMs;
    const key = segmentRenderKey(project, segment);
    let entry = cache.get(key);
    if (entry) {
      reused.push(segment.id);
    } else {
      const baseSpeed = segment.speed ?? 1;
      let speed = baseSpeed;
      let best: { wav: Uint8Array; durationMs: number; speed: number } | undefined;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        calls += 1;
        const bytes = await options.synthesize({
          route: voice.kind,
          voiceId: voice.voiceId,
          text: segment.text,
          speed,
          ...(segment.pitch ? { pitch: segment.pitch } : {}),
          ...(segment.emotion && segment.emotion !== "neutral" ? { emotion: segment.emotion } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        const pcm = parsePcm16Wav(bytes);
        const trimmed = trimSilence(monoOf(pcm), pcm.sampleRate);
        if (trimmed.samples.length === 0) {
          throw new Error(`Segment ${segment.id} produced silence; the voice or text may be unsupported.`);
        }
        const durationMs = (trimmed.samples.length / pcm.sampleRate) * 1000;
        best = {
          wav: encodePcm16Wav({ sampleRate: pcm.sampleRate, channels: [trimmed.samples] }),
          durationMs,
          speed,
        };
        const next = nextFitSpeed({ slotMs, measuredMs: durationMs, currentSpeed: speed, baseSpeed });
        if (next === undefined) break;
        speed = next;
      }
      const final = best!;
      const fit = classifyFit({ slotMs, actualMs: final.durationMs, baseSpeed: segment.speed ?? 1, usedSpeed: final.speed });
      entry = {
        wav: final.wav,
        speed: final.speed,
        durationMs: final.durationMs,
        fit,
        overflowMs: Math.max(0, Math.round(final.durationMs - slotMs)),
      };
      cache.set(key, entry);
      synthesized.push(segment.id);
    }
    const pcm = parsePcm16Wav(entry.wav);
    segmentWavs.set(segment.id, entry.wav);
    clips.push({
      segmentId: segment.id,
      startMs: segment.startMs,
      slotEndMs: segment.endMs,
      samples: pcm.channels[0]!,
      sampleRate: pcm.sampleRate,
    });
    rendered.push({
      segmentId: segment.id,
      speakerId: segment.speakerId,
      slotStartMs: segment.startMs,
      slotEndMs: segment.endMs,
      actualStartMs: segment.startMs,
      actualEndMs: Math.round(segment.startMs + entry.durationMs),
      fit: entry.fit,
      overflowMs: entry.overflowMs,
      speed: entry.speed,
      renderKey: key,
      text: segment.text,
      ...(segment.sourceText ? { sourceText: segment.sourceText } : {}),
    });
  }
  const backgroundBytes = project.background.mode === "stem" ? options.stem! : options.source;
  const background: Pcm = parsePcm16Wav(backgroundBytes);
  const { pcm, report } = mixDub({
    background,
    clips,
    mode: project.background.mode,
    duckDb: project.background.duckDb,
    fadeMs: project.background.fadeMs,
  });
  if (pcmFrames(pcm) !== pcmFrames(background)) throw new Error("Mix length differs from the background.");
  return {
    project,
    mixWav: encodePcm16Wav(pcm),
    mix: report,
    rendered,
    segmentWavs,
    synthesizedSegmentIds: synthesized,
    reusedSegmentIds: reused,
    synthesisCalls: calls,
  };
}
