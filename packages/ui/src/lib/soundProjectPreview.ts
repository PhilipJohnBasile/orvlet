/**
 * Pure helpers of the read-only sound project view (specs/sound-timeline.md "Desktop preview").
 * Parsing, lane layout and the in-browser mix preview reuse the shared sound rules; nothing here
 * touches files, the network or an audio device.
 */
import { measureLoudness, type SoundLoudness } from "@orvlet/shared/sound-loudness";
import { finalizeMix, renderMix } from "@orvlet/shared/sound-mix";
import { projectEndSeconds, soundProjectSchema, validateSoundProject, type SoundClip, type SoundProject } from "@orvlet/shared/sound-project";
import { decodeWavMono16, encodeWavMono16, type SoundLevels } from "@orvlet/shared/sound-wav";
import { getContainingDirectoryPath, getPathLeaf, joinFilePath } from "@/lib/path.js";

export const SOUND_PROJECT_FILE_NAME = "sound-project.json";

export function isSoundProjectPath(path?: string): boolean {
  return path !== undefined && getPathLeaf(path) === SOUND_PROJECT_FILE_NAME;
}

export interface ParsedSoundProject {
  project: SoundProject;
  /** Timeline-rule violations; the project is still shown, with these listed. */
  problems: string[];
}

/** Null when the text is not a sound project (the caller falls back to the code view). */
export function parseSoundProject(content: string): ParsedSoundProject | null {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return null;
  }
  const parsed = soundProjectSchema.safeParse(json);
  if (!parsed.success) return null;
  return { project: parsed.data, problems: validateSoundProject(parsed.data) };
}

export function soundAssetPath(projectFilePath: string, assetFile: string): string {
  const directory = getContainingDirectoryPath(projectFilePath);
  return directory ? joinFilePath(directory, assetFile) : assetFile;
}

export interface SoundClipLayout {
  clip: SoundClip;
  leftPercent: number;
  widthPercent: number;
  fadeInPercent: number;
  fadeOutPercent: number;
}

export interface SoundLaneLayout {
  trackId: string;
  name: string;
  gainDb: number;
  muted: boolean;
  clips: SoundClipLayout[];
}

export interface SoundTimelineLayout {
  totalSeconds: number;
  lanes: SoundLaneLayout[];
  /** Ruler marks as seconds with their percent position. */
  ticks: { seconds: number; percent: number }[];
}

const NICE_STEPS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

export function layoutSoundTimeline(project: SoundProject): SoundTimelineLayout {
  const totalSeconds = Math.max(projectEndSeconds(project), 0.1);
  const percent = (seconds: number) => Math.min(100, Math.max(0, (seconds / totalSeconds) * 100));
  const lanes = project.tracks.map((track) => ({
    trackId: track.id,
    name: track.name,
    gainDb: track.gainDb,
    muted: track.muted,
    clips: project.clips
      .filter((clip) => clip.trackId === track.id)
      .sort((a, b) => a.startSeconds - b.startSeconds || a.id.localeCompare(b.id))
      .map((clip) => ({
        clip,
        leftPercent: percent(clip.startSeconds),
        widthPercent: Math.max(0.4, percent(clip.durationSeconds)),
        fadeInPercent: clip.durationSeconds > 0 ? Math.min(100, (clip.fadeInSeconds / clip.durationSeconds) * 100) : 0,
        fadeOutPercent: clip.durationSeconds > 0 ? Math.min(100, (clip.fadeOutSeconds / clip.durationSeconds) * 100) : 0,
      })),
  }));
  const step = NICE_STEPS.find((candidate) => totalSeconds / candidate <= 10) ?? 600;
  const ticks: { seconds: number; percent: number }[] = [];
  for (let seconds = 0; seconds <= totalSeconds + 1e-9; seconds += step) ticks.push({ seconds: Math.round(seconds * 1000) / 1000, percent: percent(seconds) });
  return { totalSeconds, lanes, ticks };
}

export class SoundPreviewError extends Error {}

export interface SoundMixPreview {
  wav: Uint8Array;
  durationSeconds: number;
  levels: SoundLevels;
  loudness: SoundLoudness;
  clippedSamples: number;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The same pure mixdown `orvlet sound export` writes, rendered from the project's own asset files.
 * Every asset is re-hashed against the project record first; a changed file is refused.
 */
export async function renderSoundMixPreview(project: SoundProject, readAsset: (file: string) => Promise<Uint8Array>): Promise<SoundMixPreview> {
  if (project.clips.length === 0) throw new SoundPreviewError("The timeline has no clips to preview.");
  const samples = new Map<string, Float32Array>();
  for (const asset of project.assets) {
    if (!project.clips.some((clip) => clip.assetId === asset.id)) continue;
    const bytes = await readAsset(asset.file);
    if ((await sha256Hex(bytes)) !== asset.sha256) throw new SoundPreviewError(`Asset "${asset.id}" no longer matches its recorded SHA-256; the preview was not rendered.`);
    const decoded = decodeWavMono16(bytes);
    if (decoded.sampleRate !== project.sampleRate) throw new SoundPreviewError(`Asset "${asset.id}" is ${decoded.sampleRate} Hz; the project is ${project.sampleRate} Hz.`);
    samples.set(asset.id, decoded.samples);
  }
  const exported = finalizeMix(renderMix(project, samples));
  const wav = encodeWavMono16(exported.pcm, project.sampleRate);
  return {
    wav,
    durationSeconds: exported.pcm.length / project.sampleRate,
    levels: exported.predicted,
    loudness: measureLoudness(decodeWavMono16(wav).samples, project.sampleRate),
    clippedSamples: exported.clipped,
  };
}
