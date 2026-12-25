// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Dubbing projects in the audio studio (specs/audio-studio.md, "Dubbing"; row 1569). A dub keeps
// the user's source recording, the project (speakers, consent, timed segments, background mode),
// an optional separated background stem and the render cache under
// `<workspace>/audio-studio/dubs/<id>/`. Rendering uses the dubbing service with this Mac's Orvlet
// Engine voices; diarization and the intelligibility check use the engine's own diarization model
// and a user-chosen Whisper checkpoint; the background stem comes from the local Mel-Band RoFormer
// route of `orvlet audio`. Nothing leaves this Mac.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { parseWav as parseAnyWav, encodeWav } from "@orvlet/shared/audio-edit";
import {
  wordErrorRate,
  type AudioRoutesConfig,
  type AudioStudioRoute,
  type DiarizationStatusView,
  type DubDetail,
  type IntelligibilityReport,
} from "@orvlet/shared/audio-studio";
import {
  encodePcm16Wav,
  parsePcm16Wav,
  validateDubbingProject,
  type DubbingProject,
  type DubbingSpeaker,
} from "@orvlet/shared/dubbing-project";
import type { OrvletEngineVoice } from "@orvlet/shared/orvlet-engine";
import type { SpeakerDiarizationStatus, SpeakerIdentification } from "@orvlet/shared/speaker-identification";
import { exportDubbingProject } from "../dubbing/dubbingExport.js";
import { renderDubbingProject, type DubbingRenderCache, type DubbingRenderCacheEntry } from "../dubbing/dubbingService.js";
import type { AudioProjectHost } from "./audioProjects.js";

const DUB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
export const INTELLIGIBILITY_THRESHOLD = 0.35;

/** The engine calls a dub needs; the desktop Local Host passes its Orvlet Engine media service. */
export interface DubEngine {
  synthesize(request: { text: string; voice: string; model?: "apple-speech" | "qwen3-tts-1.7b"; speed?: number; pitch?: number; emotion?: "neutral" | "calm" | "friendly" | "excited" | "serious"; signal?: AbortSignal }): Promise<Uint8Array>;
  listVoices(options?: { signal?: AbortSignal }): Promise<readonly OrvletEngineVoice[]>;
  transcribe(request: { audio: Uint8Array; fileName: string; language?: string; whisperModelPath?: string; signal?: AbortSignal }): Promise<{ text: string }>;
  transcribeWithSpeakers(request: { audio: Uint8Array; fileName: string; speakers?: number; language?: string; whisperModelPath?: string; signal?: AbortSignal }): Promise<SpeakerIdentification>;
  speakerDiarizationStatus(options?: { signal?: AbortSignal }): Promise<SpeakerDiarizationStatus>;
  installSpeakerDiarization(): Promise<SpeakerDiarizationStatus>;
}

interface DubFile {
  version: 1;
  id: string;
  rev: number;
  updatedAt: string;
  project: DubbingProject;
  stemFile?: string;
  background?: DubDetail["background"];
  diarization?: DubDetail["diarization"];
  lastRender?: DubDetail["lastRender"];
}

interface CacheIndexEntry extends Omit<DubbingRenderCacheEntry, "wav"> {
  file: string;
}

async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(temporary, data);
  await rename(temporary, path);
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Any PCM or float WAV as 16-bit PCM (the dubbing mixer reads 16-bit). */
function toPcm16(bytes: Uint8Array): Uint8Array {
  try {
    parsePcm16Wav(bytes);
    return bytes;
  } catch {
    return new Uint8Array(encodeWav(parseAnyWav(bytes), 16));
  }
}

/** One span of a 16-bit WAV as its own WAV (for the recognizer). */
function sliceWav(bytes: Uint8Array, startMs: number, endMs: number): Uint8Array {
  const pcm = parsePcm16Wav(bytes);
  const from = Math.max(0, Math.floor((startMs / 1000) * pcm.sampleRate));
  const to = Math.max(from + 1, Math.ceil((endMs / 1000) * pcm.sampleRate));
  return encodePcm16Wav({ sampleRate: pcm.sampleRate, channels: pcm.channels.map((channel) => channel.slice(from, to)) });
}

export interface DubHostContext {
  engine: DubEngine | undefined;
  audioProjects: AudioProjectHost;
  routes: () => Promise<{ config: AudioRoutesConfig; routes: AudioStudioRoute[] }>;
  now: () => string;
}

export class DubHost {
  constructor(private readonly ctx: DubHostContext) {}

  private dir(root: string, dubId: string): string {
    if (!DUB_ID.test(dubId)) throw new Error("That dub id is not valid.");
    return join(root, "audio-studio", "dubs", dubId);
  }

  private engine(): DubEngine {
    if (!this.ctx.engine) throw new Error("Dubbing needs the Orvlet Engine, which runs only in the Orvlet desktop app on this Mac.");
    return this.ctx.engine;
  }

  private async load(root: string, dubId: string): Promise<DubFile> {
    const raw = await readFile(join(this.dir(root, dubId), "dub.json"), "utf8").catch(() => {
      throw new Error(`There is no dub ${dubId} in this project.`);
    });
    const file = JSON.parse(raw) as DubFile;
    const checked = validateDubbingProject(file.project);
    if (file.version !== 1 || file.id !== dubId || !checked.project) throw new Error(`Dub ${dubId} is invalid: ${checked.issues.map((issue) => issue.message).join(" ")}`);
    return { ...file, project: checked.project };
  }

  private async save(root: string, file: DubFile): Promise<void> {
    await writeAtomic(join(this.dir(root, file.id), "dub.json"), `${JSON.stringify(file, null, 2)}\n`);
  }

  async list(root: string): Promise<Array<{ id: string; title: string; rev: number; segments: number }>> {
    const base = join(root, "audio-studio", "dubs");
    const names = (await readdir(base).catch(() => [] as string[])).filter((name) => DUB_ID.test(name)).sort();
    const out: Array<{ id: string; title: string; rev: number; segments: number }> = [];
    for (const name of names) {
      try {
        const dub = await this.load(root, name);
        out.push({ id: dub.id, title: dub.project.title, rev: dub.rev, segments: dub.project.segments.length });
      } catch {
        out.push({ id: name, title: `${name} (unreadable)`, rev: 0, segments: 0 });
      }
    }
    return out;
  }

  private async voices(): Promise<DubDetail["voices"]> {
    if (!this.ctx.engine) return [];
    try {
      return (await this.ctx.engine.listVoices()).map((voice) => ({ id: voice.id, name: voice.name, language: voice.language }));
    } catch {
      return [];
    }
  }

  async create(root: string, request: { title: string; sourcePath: string; rightsStatement: string; targetLanguage: string }): Promise<DubDetail> {
    const bytes = toPcm16(new Uint8Array(await readFile(request.sourcePath)));
    const pcm = parsePcm16Wav(bytes);
    const durationMs = Math.floor(((pcm.channels[0]?.length ?? 0) / pcm.sampleRate) * 1000);
    if (durationMs < 500) throw new Error("The source recording is shorter than half a second.");
    const id = `dub-${randomUUID().slice(0, 8)}`;
    await writeAtomic(join(this.dir(root, id), "source.wav"), bytes);
    const voices = await this.voices();
    const english = voices.find((voice) => voice.language?.toLowerCase().startsWith(request.targetLanguage.slice(0, 2).toLowerCase())) ?? voices[0];
    const project: DubbingProject = {
      version: 1,
      id,
      title: request.title,
      createdAt: this.ctx.now(),
      source: { fileName: request.sourcePath.split("/").at(-1) ?? "source.wav", durationMs, sampleRate: pcm.sampleRate, rightsStatement: request.rightsStatement },
      targetLanguage: request.targetLanguage,
      speakers: [{ id: "speaker-1", label: "Speaker 1", voice: { kind: "system", voiceId: english?.id ?? "com.apple.voice.compact.en-US.Samantha" } }],
      segments: [{ id: "s001", speakerId: "speaker-1", startMs: 0, endMs: Math.min(durationMs, 3000), text: "New line" }],
      background: { mode: "duck", duckDb: 18, fadeMs: 80 },
    };
    await this.save(root, { version: 1, id, rev: 1, updatedAt: this.ctx.now(), project });
    return this.detail(root, id);
  }

  async detail(root: string, dubId: string): Promise<DubDetail> {
    const dub = await this.load(root, dubId);
    const { routes } = await this.ctx.routes();
    const checked = validateDubbingProject(dub.project);
    return {
      kind: "dub",
      dub: { id: dub.id, rev: dub.rev, updatedAt: dub.updatedAt, sourceFile: join(this.dir(root, dubId), "source.wav"), ...(dub.stemFile ? { stemFile: join(this.dir(root, dubId), dub.stemFile) } : {}) },
      project: dub.project,
      issues: checked.issues,
      routes: routes.filter((route) => route.area === "dubbing" || route.id === "mlx-mel-roformer"),
      voices: await this.voices(),
      ...(dub.diarization ? { diarization: dub.diarization } : {}),
      ...(dub.background ? { background: dub.background } : {}),
      ...(dub.lastRender ? { lastRender: dub.lastRender } : {}),
    };
  }

  async edit(root: string, dubId: string, expectedRev: number, project: DubbingProject): Promise<DubDetail> {
    const dub = await this.load(root, dubId);
    if (dub.rev !== expectedRev) throw new Error(`Dub ${dubId} changed (revision ${dub.rev}); reload it before editing.`);
    if (project.id !== dubId) throw new Error("A dub keeps its id.");
    const checked = validateDubbingProject(project);
    if (!checked.project) throw new Error(checked.issues.map((issue) => issue.message).join(" "));
    if (project.background.mode === "stem" && !dub.stemFile) throw new Error("Separate a background stem before choosing the stem background.");
    // The source recording itself is fixed; its facts cannot be edited.
    const next: DubFile = { ...dub, rev: dub.rev + 1, updatedAt: this.ctx.now(), project: { ...checked.project, source: { ...checked.project.source, durationMs: dub.project.source.durationMs, sampleRate: dub.project.source.sampleRate } } };
    await this.save(root, next);
    return this.detail(root, dubId);
  }

  async diarizationStatus(): Promise<DiarizationStatusView> {
    const status = await this.engine().speakerDiarizationStatus();
    return { kind: "diarization", state: status.state, detail: `${status.name} (${status.repository}@${status.revision.slice(0, 12)}, ${status.license ?? "licence unknown"}, about ${Math.round(status.expectedBytes / 1e6)} MB)${status.error ? `: ${status.error}` : ""}` };
  }

  async installDiarization(): Promise<DiarizationStatusView> {
    const status = await this.engine().installSpeakerDiarization();
    return { kind: "diarization", state: status.state, ...(status.error ? { detail: status.error } : {}) };
  }

  /** Diarizes and transcribes the source; speakers and timed segments replace the project's. */
  async diarize(root: string, dubId: string, signal: AbortSignal): Promise<DubDetail> {
    const dub = await this.load(root, dubId);
    const { config } = await this.ctx.routes();
    const source = new Uint8Array(await readFile(join(this.dir(root, dubId), "source.wav")));
    const identified = await this.engine().transcribeWithSpeakers({
      audio: source,
      fileName: "source.wav",
      ...(dub.project.source.language ? { language: dub.project.source.language } : {}),
      ...(config.models.whisper ? { whisperModelPath: config.models.whisper } : {}),
      signal,
    });
    const voices = await this.voices();
    const pool = voices.filter((voice) => voice.language?.toLowerCase().startsWith(dub.project.targetLanguage.slice(0, 2).toLowerCase()));
    const speakers: DubbingSpeaker[] = identified.speakers.map((speaker, index) => ({
      id: `speaker-${index + 1}`,
      label: `Speaker ${index + 1}`,
      voice: { kind: "system", voiceId: (pool[index % Math.max(1, pool.length)] ?? voices[0])?.id ?? "com.apple.voice.compact.en-US.Samantha" },
    }));
    const mapping = new Map(identified.speakers.map((speaker, index) => [speaker.id, `speaker-${index + 1}`]));
    // Transcript segments carry the speaker; consecutive pieces of one speaker form one dub segment.
    const pieces = (identified.transcript?.segments ?? []).filter((piece) => piece.start !== null && piece.end !== null && piece.speaker !== null && piece.text.trim());
    const segments: DubbingProject["segments"] = [];
    for (const piece of pieces) {
      const speakerId = mapping.get(piece.speaker as string);
      if (!speakerId) continue;
      const startMs = Math.max(0, Math.round((piece.start as number) * 1000));
      const endMs = Math.min(dub.project.source.durationMs, Math.round((piece.end as number) * 1000));
      if (endMs - startMs < 200) continue;
      const last = segments.at(-1);
      if (last && last.speakerId === speakerId && startMs - last.endMs < 400) {
        last.endMs = endMs;
        last.sourceText = `${last.sourceText ?? ""} ${piece.text.trim()}`.trim();
        last.text = last.sourceText;
      } else {
        const text = piece.text.trim();
        segments.push({ id: `s${String(segments.length + 1).padStart(3, "0")}`, speakerId, startMs, endMs, sourceText: text, text });
      }
    }
    // Same-speaker overlaps cannot render; drop the later piece's overlap by trimming its start.
    for (let index = 1; index < segments.length; index += 1) {
      const previous = segments.slice(0, index).reverse().find((segment) => segment.speakerId === segments[index]!.speakerId);
      if (previous && segments[index]!.startMs < previous.endMs) segments[index]!.startMs = previous.endMs;
    }
    const usable = segments.filter((segment) => segment.endMs - segment.startMs >= 200);
    if (speakers.length === 0 || usable.length === 0) throw new Error("Diarization found no speech with text in this recording; the project is unchanged.");
    const project: DubbingProject = { ...dub.project, speakers, segments: usable };
    const checked = validateDubbingProject(project);
    if (!checked.project) throw new Error(`The diarized project is not valid: ${checked.issues.map((issue) => issue.message).join(" ")}`);
    await this.save(root, {
      ...dub,
      rev: dub.rev + 1,
      updatedAt: this.ctx.now(),
      project: checked.project,
      diarization: { speakers: speakers.length, segments: usable.length, model: `Orvlet Engine speaker diarization${config.models.whisper ? ` + ${config.models.whisper.split("/").at(-1)}` : ""}`, at: this.ctx.now() },
    });
    return this.detail(root, dubId);
  }

  /** Separates the source with the vocal route; the instrumental residual becomes the background stem. */
  async separateBackground(root: string, dubId: string, signal: AbortSignal): Promise<DubDetail> {
    const dub = await this.load(root, dubId);
    const dir = this.dir(root, dubId);
    const workRoot = join(dir, "separation");
    await rm(workRoot, { recursive: true, force: true });
    await mkdir(workRoot, { recursive: true });
    // An audio project inside the dub, so the separation job, its hashes and history are kept.
    const projectRoot = join(workRoot, "root");
    const created = await this.ctx.audioProjects.create(projectRoot, `${dub.project.title} background`);
    const imported = await this.ctx.audioProjects.import(projectRoot, created.project.id, join(dir, "source.wav"), "Dub source (rights stated in the dub)");
    const source = imported.sources[0];
    if (!source) throw new Error("The source could not be imported for separation.");
    const separated = await this.ctx.audioProjects.separate(projectRoot, { projectId: created.project.id, sourceId: source.id, routeId: "mlx-mel-roformer", stem: "vocals" }, signal);
    const residual = separated.sources.find((candidate) => candidate.origin.kind === "separation-residual");
    if (!residual) throw new Error("The separation produced no instrumental residual.");
    const stem = toPcm16(new Uint8Array(await readFile(join(created.project.dir, residual.file))));
    await writeAtomic(join(dir, "background.wav"), stem);
    await this.save(root, {
      ...dub,
      rev: dub.rev + 1,
      updatedAt: this.ctx.now(),
      stemFile: "background.wav",
      project: { ...dub.project, background: { ...dub.project.background, mode: "stem" } },
      background: { route: "mlx-mel-roformer", model: residual.origin.model ?? "Mel-Band RoFormer", at: this.ctx.now(), sha256: sha256(stem) },
    });
    return this.detail(root, dubId);
  }

  private async loadCache(dir: string): Promise<DubbingRenderCache> {
    const index = JSON.parse(await readFile(join(dir, "cache", "index.json"), "utf8").catch(() => "{}")) as Record<string, CacheIndexEntry>;
    const cache: DubbingRenderCache = new Map();
    for (const [key, entry] of Object.entries(index)) {
      const wav = await readFile(join(dir, "cache", entry.file)).catch(() => undefined);
      if (wav) cache.set(key, { wav: new Uint8Array(wav), speed: entry.speed, durationMs: entry.durationMs, fit: entry.fit, overflowMs: entry.overflowMs });
    }
    return cache;
  }

  private async saveCache(dir: string, cache: DubbingRenderCache): Promise<void> {
    const index: Record<string, CacheIndexEntry> = {};
    for (const [key, entry] of cache) {
      const file = `${sha256(new TextEncoder().encode(key)).slice(0, 24)}.wav`;
      await writeAtomic(join(dir, "cache", file), entry.wav);
      index[key] = { file, speed: entry.speed, durationMs: entry.durationMs, fit: entry.fit, overflowMs: entry.overflowMs };
    }
    await writeAtomic(join(dir, "cache", "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  }

  async render(root: string, dubId: string, checkIntelligibility: boolean, signal: AbortSignal): Promise<DubDetail> {
    const dub = await this.load(root, dubId);
    const dir = this.dir(root, dubId);
    const engine = this.engine();
    const source = new Uint8Array(await readFile(join(dir, "source.wav")));
    const stem = dub.stemFile ? new Uint8Array(await readFile(join(dir, dub.stemFile))) : undefined;
    const cache = await this.loadCache(dir);
    const result = await renderDubbingProject({
      project: dub.project,
      source,
      ...(stem ? { stem } : {}),
      cache,
      signal,
      synthesize: (request) =>
        engine.synthesize({
          text: request.text,
          voice: request.voiceId,
          ...(request.route === "neural" ? { model: "qwen3-tts-1.7b" as const } : {}),
          speed: request.speed,
          ...(request.pitch ? { pitch: request.pitch } : {}),
          ...(request.emotion ? { emotion: request.emotion as "neutral" } : {}),
          ...(request.signal ? { signal: request.signal } : {}),
        }),
    });
    await this.saveCache(dir, cache);
    const exportDir = join(dir, "export");
    const staging = join(dir, `.export-${randomUUID().slice(0, 8)}`);
    const files = await exportDubbingProject(staging, result);
    let intelligibility: IntelligibilityReport | undefined;
    if (checkIntelligibility) {
      const { config, routes } = await this.ctx.routes();
      const asr = routes.find((route) => route.id === "engine-whisper-asr");
      if (!asr?.available || !config.models.whisper) throw new Error(asr?.reason ?? "Set the Whisper model folder to check intelligibility.");
      const segments: IntelligibilityReport["segments"] = [];
      for (const rendered of result.rendered) {
        if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
        // The recognizer hears the final mix in the segment's actual span, background included.
        const clip = sliceWav(result.mixWav, rendered.actualStartMs, Math.min(dub.project.source.durationMs, rendered.actualEndMs + 150));
        const heard = (await engine.transcribe({ audio: clip, fileName: `${rendered.segmentId}.wav`, language: dub.project.targetLanguage, whisperModelPath: config.models.whisper, signal })).text.trim();
        const wer = wordErrorRate(rendered.text, heard);
        segments.push({ id: rendered.segmentId, expected: rendered.text, heard, wordErrorRate: wer, passed: wer <= INTELLIGIBILITY_THRESHOLD });
      }
      intelligibility = {
        model: config.models.whisper,
        segments,
        meanWordErrorRate: Number((segments.reduce((sum, entry) => sum + entry.wordErrorRate, 0) / Math.max(1, segments.length)).toFixed(3)),
        threshold: INTELLIGIBILITY_THRESHOLD,
      };
      await writeAtomic(join(staging, "intelligibility.json"), `${JSON.stringify(intelligibility, null, 2)}\n`);
    }
    await rm(exportDir, { recursive: true, force: true });
    await rename(staging, exportDir);
    const names = [files.project, files.mix, files.transcript, files.srt, files.report, ...files.segments].map((path) => path.slice(staging.length + 1));
    if (intelligibility) names.push("intelligibility.json");
    await this.save(root, {
      ...dub,
      lastRender: {
        at: this.ctx.now(),
        mix: result.mix,
        rendered: result.rendered,
        files: names.map((name) => `export/${name}`),
        synthesisCalls: result.synthesisCalls,
        reusedSegmentIds: result.reusedSegmentIds,
        ...(intelligibility ? { intelligibility } : {}),
      },
    });
    return this.detail(root, dubId);
  }
}
