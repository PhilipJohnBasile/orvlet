/** Mixdown, predicted levels and export manifest (specs/sound-timeline.md "Preview, timeline and export"). Pure. */
import { projectEndSeconds, type SoundClip, type SoundProject } from "./sound-project.js";
import { measureLoudness, type SoundLoudness } from "./sound-loudness.js";
import { measureLevels, quantize16, roundDb, type SoundLevels } from "./sound-wav.js";

export const SOUND_LEVEL_TOLERANCE_DB = 0.05;
export const SOUND_LOUDNESS_TOLERANCE_LU = 0.1;

export class SoundMixError extends Error {}

export interface ClipRender {
  clip: SoundClip;
  startSample: number;
  sampleCount: number;
  /** The clip's own contribution after clip gain, fades and track gain. */
  levels: SoundLevels;
}

export interface MixRender {
  sampleRate: number;
  mix: Float32Array;
  clips: ClipRender[];
}

const dbToLinear = (db: number) => 10 ** (db / 20);

function clipSamples(project: SoundProject, clip: SoundClip, source: Float32Array): Float32Array {
  const rate = project.sampleRate;
  const count = Math.max(1, Math.round(clip.durationSeconds * rate));
  const offset = Math.round(clip.assetOffsetSeconds * rate);
  const out = new Float32Array(count);
  const fadeIn = Math.round(clip.fadeInSeconds * rate);
  const fadeOut = Math.round(clip.fadeOutSeconds * rate);
  const gain = dbToLinear(clip.gainDb);
  for (let index = 0; index < count; index += 1) {
    const position = offset + index;
    const value = clip.loop ? source[position % source.length] : source[position];
    if (value === undefined) throw new SoundMixError(`Clip "${clip.id}" reads past the end of its asset; no padding is done.`);
    let envelope = gain;
    if (fadeIn > 0 && index < fadeIn) envelope *= index / fadeIn;
    if (fadeOut > 0 && index >= count - fadeOut) envelope *= (count - 1 - index) / fadeOut;
    out[index] = value * envelope;
  }
  return out;
}

/** Render the whole project to float samples. `assetSamples` maps asset id to decoded samples. */
export function renderMix(project: SoundProject, assetSamples: ReadonlyMap<string, Float32Array>): MixRender {
  const rate = project.sampleRate;
  const total = Math.max(1, Math.ceil(projectEndSeconds(project) * rate));
  const mix = new Float32Array(total);
  const tracks = new Map(project.tracks.map((track) => [track.id, track]));
  const clips: ClipRender[] = [];
  for (const clip of project.clips) {
    const source = assetSamples.get(clip.assetId);
    const track = tracks.get(clip.trackId);
    if (!source || !track) throw new SoundMixError(`Clip "${clip.id}" cannot be rendered: its asset or track is missing.`);
    const samples = clipSamples(project, clip, source);
    const trackGain = track.muted ? 0 : dbToLinear(track.gainDb);
    const start = Math.round(clip.startSeconds * rate);
    for (let index = 0; index < samples.length && start + index < total; index += 1) {
      const value = (samples[index] ?? 0) * trackGain;
      samples[index] = value;
      mix[start + index] = (mix[start + index] ?? 0) + value;
    }
    clips.push({ clip, startSample: start, sampleCount: samples.length, levels: measureLevels(samples) });
  }
  return { sampleRate: rate, mix, clips };
}

export interface MixExport {
  pcm: Int16Array;
  clipped: number;
  predicted: SoundLevels;
  predictedLoudness: SoundLoudness;
}

/** Quantize the mix. `predicted` is measured on the float mix, clamped to full scale like the file. */
export function finalizeMix(render: MixRender): MixExport {
  const { pcm, clipped } = quantize16(render.mix);
  const clamped = new Float32Array(render.mix.length);
  for (let index = 0; index < clamped.length; index += 1) clamped[index] = Math.max(-1, Math.min(1, render.mix[index] ?? 0));
  return { pcm, clipped, predicted: measureLevels(clamped), predictedLoudness: measureLoudness(clamped, render.sampleRate) };
}

export interface SoundManifestInput {
  project: SoundProject;
  projectSha256: string;
  render: MixRender;
  clipped: number;
  predicted: SoundLevels;
  measured: SoundLevels;
  predictedLoudness: SoundLoudness;
  measuredLoudness: SoundLoudness;
  /** Levels measured from the decoded WAV over each clip's span, keyed by clip id. */
  measuredSpans: ReadonlyMap<string, SoundLevels>;
  wavFile: string;
  wavSha256: string;
  wavBytes: number;
  exportedAt: string;
}

export function levelsAgree(a: SoundLevels, b: SoundLevels): boolean {
  return Math.abs(a.peakDbfs - b.peakDbfs) <= SOUND_LEVEL_TOLERANCE_DB && Math.abs(a.rmsDbfs - b.rmsDbfs) <= SOUND_LEVEL_TOLERANCE_DB;
}

export function loudnessAgree(a: SoundLoudness, b: SoundLoudness): boolean {
  if (a.integratedLufs === null || b.integratedLufs === null) return a.integratedLufs === b.integratedLufs;
  return Math.abs(a.integratedLufs - b.integratedLufs) <= SOUND_LOUDNESS_TOLERANCE_LU;
}

export function buildSoundManifest(input: SoundManifestInput) {
  const { project, render } = input;
  const overlaps = (clip: SoundClip) =>
    project.clips.some((other) => other.id !== clip.id && other.startSeconds < clip.startSeconds + clip.durationSeconds && clip.startSeconds < other.startSeconds + other.durationSeconds);
  return {
    object: "orvlet.sound-export-manifest",
    version: 1,
    exportedAt: input.exportedAt,
    projectName: project.name,
    projectSha256: input.projectSha256,
    wav: { file: input.wavFile, sha256: input.wavSha256, bytes: input.wavBytes, sampleRate: render.sampleRate, channels: 1, bitsPerSample: 16, samples: render.mix.length, durationSeconds: roundDb(render.mix.length / render.sampleRate) },
    levels: { predicted: input.predicted, measured: input.measured, toleranceDb: SOUND_LEVEL_TOLERANCE_DB, clippedSamples: input.clipped, loudness: { standard: "ITU-R BS.1770-4 integrated, gated", predicted: input.predictedLoudness, measured: input.measuredLoudness, toleranceLu: SOUND_LOUDNESS_TOLERANCE_LU } },
    tracks: project.tracks,
    clips: render.clips.map(({ clip, startSample, sampleCount, levels }) => {
      const asset = project.assets.find((candidate) => candidate.id === clip.assetId);
      return {
        id: clip.id,
        assetId: clip.assetId,
        trackId: clip.trackId,
        startSeconds: clip.startSeconds,
        endSeconds: roundDb(clip.startSeconds + clip.durationSeconds),
        durationSeconds: clip.durationSeconds,
        startSample,
        sampleCount,
        loop: clip.loop,
        assetOffsetSeconds: clip.assetOffsetSeconds,
        fadeInSeconds: clip.fadeInSeconds,
        fadeOutSeconds: clip.fadeOutSeconds,
        gainDb: clip.gainDb,
        loopRepeats: clip.loop && asset ? roundDb(clip.durationSeconds / asset.durationSeconds) : 0,
        levels: { predictedIsolated: levels, measuredInMix: input.measuredSpans.get(clip.id) ?? null, overlapsOtherClip: overlaps(clip) },
      };
    }),
    assets: project.assets.map((asset) => ({
      id: asset.id,
      file: asset.file,
      sha256: asset.sha256,
      durationSeconds: asset.durationSeconds,
      loopable: asset.loopable,
      integratedLufs: asset.integratedLufs ?? null,
      source: asset.source,
      provenance: asset.provenance,
    })),
    jobs: project.jobs.map((job) => ({ id: job.id, route: job.route, state: job.state, assetId: job.assetId ?? null, billing: job.billing ?? null })),
  };
}
