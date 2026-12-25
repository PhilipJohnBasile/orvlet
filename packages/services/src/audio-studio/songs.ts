// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Songs in the audio studio (specs/audio-studio.md, "Songs"; row 1566): an editable arrangement per
// song under `<workspace>/audio-studio/songs/<id>/song.json`, and export bundles beside it. Exports
// render with the built-in notation synthesizer or a qualified local model route (MusicGen); a
// reopened export is verified against its recorded hashes before it is shown.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import {
  applySongEdit,
  newSongArrangement,
  songPrompt,
  type AudioRoutesConfig,
  type AudioStudioRoute,
  type SongDetail,
  type SongEdit,
  type SongExportSummary,
  type SongSummary,
} from "@orvlet/shared/audio-studio";
import {
  admitRender,
  arrangementToYueAbc,
  arrangementToYueLyrics,
  durationSeconds,
  exportBundle,
  openBundle,
  TRACK_KINDS,
  validateArrangement,
  type Arrangement,
  type RouteQualification,
} from "@orvlet/shared/music-arrangement";
import { applyWavTempoMetadata, exportWavBytesToMp3 } from "./audioExport.js";
import type { ExtendedAudioRoutesConfig, ExtendedAudioStudioRoute } from "./audioRoutes.js";
import { runMusicGenSynthesis } from "./musicGenHelper.js";
import { runYue2VocalSynthesis, YUE2_LICENSE, YUE2_MAX_SECONDS, YUE2_MODEL_ID } from "./yue2Helper.js";

const SONG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
export const MUSICGEN_MODEL_ID = "facebook/musicgen-small";
/** MusicGen small generates at most 30 s per request. */
export const MUSICGEN_MAX_SECONDS = 30;

interface SongFile {
  version: 1;
  id: string;
  rev: number;
  updatedAt: string;
  arrangement: Arrangement;
}

async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(temporary, data);
  await rename(temporary, path);
}

async function walk(dir: string, base = dir, out = new Map<string, Uint8Array>()): Promise<Map<string, Uint8Array>> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path, base, out);
    else if (entry.isFile()) out.set(relative(base, path).split("\\").join("/"), new Uint8Array(await readFile(path)));
  }
  return out;
}

/** The revision recorded by a Hugging Face download into a plain folder, when there is one. */
async function folderRevision(folder: string): Promise<string | undefined> {
  const line = (await readFile(join(folder, ".cache", "huggingface", "download", "model.safetensors.metadata"), "utf8").catch(() => "")).split("\n")[0]?.trim();
  return line && /^[0-9a-f]{40}$/u.test(line) ? line : undefined;
}

export interface SongHostContext {
  routes: () => Promise<{ config: AudioRoutesConfig | ExtendedAudioRoutesConfig; routes: ExtendedAudioStudioRoute[] }>;
  now: () => string;
  /** Environment for helper processes (offline Hugging Face, no telemetry). */
  helperEnv: () => Record<string, string | undefined>;
}

export interface ExtendedSongExportRequest {
  songId: string;
  routeId: "notation-synth" | "local-musicgen" | "local-yue2";
  prompt?: string;
  seed?: number;
  format?: "wav" | "mp3";
  bitrateKbps?: 128 | 192 | 256 | 320;
  bpm?: number;
  style?: string;
  ffmpegPath?: string;
}

export interface ExtendedSongExportDetail extends SongDetail {
  exportMeta?: {
    exportId: string;
    format: "wav" | "mp3";
    bpm: number;
    vocals: boolean;
    mp3File?: string;
    mp3Sha256?: string;
  };
}

export class SongHost {
  constructor(private readonly ctx: SongHostContext) {}

  private dir(root: string, songId: string): string {
    if (!SONG_ID.test(songId)) throw new Error("That song id is not valid.");
    return join(root, "audio-studio", "songs", songId);
  }

  private async load(root: string, songId: string): Promise<SongFile> {
    const raw = await readFile(join(this.dir(root, songId), "song.json"), "utf8").catch(() => {
      throw new Error(`There is no song ${songId} in this project.`);
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Song ${songId} is not readable JSON.`);
    }
    const file = parsed as Partial<SongFile>;
    const valid = validateArrangement(file.arrangement);
    if (file.version !== 1 || file.id !== songId || typeof file.rev !== "number" || !valid.ok) {
      throw new Error(`Song ${songId} is invalid${valid.ok ? "" : `: ${valid.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`}.`);
    }
    return { version: 1, id: songId, rev: file.rev, updatedAt: String(file.updatedAt ?? ""), arrangement: valid.arrangement };
  }

  async list(root: string): Promise<SongSummary[]> {
    const base = join(root, "audio-studio", "songs");
    const names = await readdir(base).catch(() => [] as string[]);
    const out: SongSummary[] = [];
    for (const name of names.filter((entry) => SONG_ID.test(entry)).sort()) {
      try {
        const song = await this.load(root, name);
        // Count export bundles only: each has a sibling `<id>.meta.json` and may have a hidden staging folder.
        const exports = (await readdir(join(base, name, "exports")).catch(() => [] as string[])).filter((entry) => SONG_ID.test(entry));
        out.push({ id: song.id, title: song.arrangement.title, rev: song.rev, updatedAt: song.updatedAt, exports: exports.length });
      } catch (error) {
        out.push({ id: name, title: name, rev: 0, updatedAt: "", exports: 0, invalid: error instanceof Error ? error.message : String(error) });
      }
    }
    return out;
  }

  async create(root: string, title: string): Promise<SongDetail> {
    const id = `song-${randomUUID().slice(0, 8)}`;
    const file: SongFile = { version: 1, id, rev: 1, updatedAt: this.ctx.now(), arrangement: newSongArrangement(title) };
    await writeAtomic(join(this.dir(root, id), "song.json"), `${JSON.stringify(file, null, 2)}\n`);
    return this.detail(root, id);
  }

  async edit(root: string, songId: string, expectedRev: number, edit: SongEdit): Promise<SongDetail> {
    const song = await this.load(root, songId);
    if (song.rev !== expectedRev) throw new Error(`Song ${songId} changed (revision ${song.rev}); reload it before editing.`);
    const arrangement = applySongEdit(song.arrangement, edit);
    const next: SongFile = { ...song, rev: song.rev + 1, updatedAt: this.ctx.now(), arrangement };
    await writeAtomic(join(this.dir(root, songId), "song.json"), `${JSON.stringify(next, null, 2)}\n`);
    return this.detail(root, songId);
  }

  private async exportsOf(root: string, songId: string): Promise<SongExportSummary[]> {
    const base = join(this.dir(root, songId), "exports");
    const names = (await readdir(base).catch(() => [] as string[])).filter((name) => SONG_ID.test(name)).sort();
    const out: SongExportSummary[] = [];
    for (const name of names) {
      const files = await walk(join(base, name)).catch(() => new Map<string, Uint8Array>());
      const meta = JSON.parse(await readFile(join(base, `${name}.meta.json`), "utf8").catch(() => "{}")) as { createdAt?: string; routeId?: string };
      const opened = await openBundle(files);
      if (opened.ok) {
        out.push({
          id: name,
          createdAt: meta.createdAt ?? "",
          routeId: meta.routeId ?? opened.provenance.route.kind,
          files: [...files.keys()].sort(),
          verified: true,
          problems: [],
          provenance: opened.provenance,
          audio: { ...opened.audio, seconds: Number((opened.audio.frames / opened.audio.sampleRate).toFixed(3)) },
        });
      } else {
        out.push({ id: name, createdAt: meta.createdAt ?? "", routeId: meta.routeId ?? "", files: [...files.keys()].sort(), verified: false, problems: opened.problems });
      }
    }
    return out;
  }

  async detail(root: string, songId: string, lastExport?: SongDetail["lastExport"]): Promise<SongDetail> {
    const song = await this.load(root, songId);
    const { routes } = await this.ctx.routes();
    return {
      kind: "song",
      song: { id: song.id, rev: song.rev, updatedAt: song.updatedAt },
      arrangement: song.arrangement,
      durationSeconds: Number(durationSeconds(song.arrangement).toFixed(3)),
      issues: [],
      exports: await this.exportsOf(root, songId),
      routes: routes.filter((route): route is AudioStudioRoute => route.area === "song"),
      trackKinds: [...TRACK_KINDS],
      ...(lastExport ? { lastExport } : {}),
    };
  }

  /** Renders and writes one export bundle. A refusal writes nothing and is returned in `lastExport`. */
  async export(
    root: string,
    request: ExtendedSongExportRequest,
    signal: AbortSignal,
  ): Promise<ExtendedSongExportDetail> {
    const song = await this.load(root, request.songId);
    const effectiveBpm = request.bpm ?? song.arrangement.bpm;
    const a = request.bpm !== undefined ? applySongEdit(song.arrangement, { type: "setTempo", bpm: request.bpm }) : song.arrangement;
    const format = request.format ?? "wav";
    const style = request.style?.trim() || a.references.filter((r) => r.kind === "style").map((r) => r.title).join(", ");
    let result;
    let vocalsPerformed = false;

    if (request.routeId === "notation-synth") {
      result = await exportBundle(a);
    } else {
      const { config, routes } = await this.ctx.routes();
      const models = config.models as ExtendedAudioRoutesConfig["models"];
      const isYue2 = request.routeId === "local-yue2";
      const route = routes.find((candidate) => candidate.id === request.routeId);
      const folder = isYue2 ? models.yue2 : models.musicgen;
      const yue2Synth = (config as ExtendedAudioRoutesConfig).yue2Synth;
      if (!route?.available || !config.python || !folder || (isYue2 && !yue2Synth)) {
        return this.detail(root, request.songId, {
          ok: false,
          code: "route-unavailable",
          message: route?.reason ?? `The ${request.routeId} route is not configured.`,
        });
      }
      const revision = await folderRevision(folder);
      const qualification: RouteQualification = isYue2
        ? { route: { kind: "local-model", modelId: YUE2_MODEL_ID, ...(revision ? { revision } : {}) }, maxDurationSeconds: YUE2_MAX_SECONDS, input: "lyrics", returnsStems: false, returnsVocals: true }
        : { route: { kind: "local-model", modelId: MUSICGEN_MODEL_ID, ...(revision ? { revision } : {}) }, maxDurationSeconds: MUSICGEN_MAX_SECONDS, input: "either", returnsStems: false, returnsVocals: false };
      // Admission first (duration, lyrics): a refusal runs nothing.
      const admitted = admitRender(a, qualification.route, [qualification]);
      if (!admitted.ok) return this.detail(root, request.songId, { ok: false, code: admitted.refusal.code, message: admitted.refusal.message });
      const prompt = songPrompt(a, request.prompt);
      const seed = request.seed ?? 1566;
      const seconds = Math.max(1, Number(durationSeconds(a).toFixed(3)));
      const work = isYue2 ? await mkdtemp(join(tmpdir(), "orvlet-yue2-")) : undefined;
      try {
        const synth = isYue2
          ? await runYue2VocalSynthesis(
              {
                pythonPath: config.python,
                modelDir: folder,
                synthPath: yue2Synth!,
                // The song's score: YuE2 sings the melody the user wrote (an edited note re-renders differently).
                abc: arrangementToYueAbc(a),
                workDir: work!,
                prompt,
                lyrics: arrangementToYueLyrics(a),
                style,
                bpm: effectiveBpm,
                seconds,
                seed,
                outputWavPath: join(work!, "song.wav"),
              },
              { env: this.ctx.helperEnv(), signal },
            ).then((yue) => ({
              wavBytes: yue.wavBytes,
              sampleRate: yue.sampleRate,
              seconds: yue.seconds,
              weightsSha256: yue.weightsSha256,
              helperSha256: createHash("sha256").update("local-yue2").digest("hex"),
              license: YUE2_LICENSE,
              vocals: yue.vocals,
            }))
          : await runMusicGenSynthesis({
              pythonPath: config.python,
              modelDir: folder,
              prompt,
              seconds,
              seed,
              env: this.ctx.helperEnv(),
              signal,
            }).then((mg) => ({
              ...mg,
              license: "CC-BY-NC-4.0 (model weights; non-commercial use only)",
              vocals: false,
            }));
        vocalsPerformed = synth.vocals;
        const taggedWav = isYue2 || request.bpm !== undefined
          ? applyWavTempoMetadata(synth.wavBytes, { bpm: effectiveBpm, title: a.title, genre: style })
          : synth.wavBytes;
        result = await exportBundle(a, {
          route: qualification.route,
          qualifications: [qualification],
          generatedAudio: taggedWav,
          generation: {
            prompt,
            seed,
            sampleRate: synth.sampleRate,
            seconds: synth.seconds,
            weightsSha256: synth.weightsSha256,
            helperSha256: synth.helperSha256,
            license: synth.license,
          },
        });
      } catch (err) {
        return this.detail(root, request.songId, {
          ok: false,
          code: "route-failed",
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (work) await rm(work, { recursive: true, force: true });
      }
    }
    if (!result.ok) return this.detail(root, request.songId, { ok: false, code: result.refusal.code, message: result.refusal.message });
    const exportId = `x${Date.now().toString(36)}${randomUUID().slice(0, 4)}`;
    const base = join(this.dir(root, request.songId), "exports");
    const staging = join(base, `.${exportId}.partial`);
    try {
      for (const file of result.files) await writeAtomic(join(staging, file.name), file.bytes);
      let mp3Sha256: string | undefined;
      if (format === "mp3") {
        const wavEntry = result.files.find((f) => f.name === "song.wav");
        if (!wavEntry) throw new Error("Export bundle lacks song.wav for MP3 conversion.");
        const mp3 = await exportWavBytesToMp3({
          wavBytes: wavEntry.bytes,
          mp3Path: join(staging, "song.mp3"),
          bpm: effectiveBpm,
          title: a.title,
          genre: style || undefined,
          ...(request.bitrateKbps ? { bitrateKbps: request.bitrateKbps } : {}),
          ...(request.ffmpegPath ? { ffmpegPath: request.ffmpegPath } : {}),
          signal,
        });
        mp3Sha256 = mp3.sha256;
      }
      await writeAtomic(
        join(base, `${exportId}.meta.json`),
        `${JSON.stringify({
          createdAt: this.ctx.now(),
          routeId: request.routeId,
          songRev: song.rev,
          format,
          bpm: effectiveBpm,
          vocals: vocalsPerformed,
          ...(mp3Sha256 ? { mp3File: "song.mp3", mp3Sha256 } : {}),
        }, null, 2)}\n`,
      );
      await rename(staging, join(base, exportId));
      const detail = await this.detail(root, request.songId, { ok: true, exportId, unsupportedOutputs: result.provenance.unsupportedOutputs });
      return {
        ...detail,
        exportMeta: {
          exportId,
          format,
          bpm: effectiveBpm,
          vocals: vocalsPerformed,
          ...(mp3Sha256 ? { mp3File: "song.mp3", mp3Sha256 } : {}),
        },
      };
    } catch (err) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      return this.detail(root, request.songId, {
        ok: false,
        code: "audio-export-failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
