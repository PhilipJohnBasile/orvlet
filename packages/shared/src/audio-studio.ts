// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Audio studio protocol (specs/audio-studio.md): songs (row 1566), non-destructive audio projects
 * (row 1568) and dubbing projects (row 1569) on the Host that owns the workspace. One validated
 * request union crosses the artifact service; the Host answers with plain data.
 */
import { z } from "zod";
import { dubbingProjectSchema, type DubbingProject, type MixReport, type ProjectIssue, type RenderedSegment } from "./dubbing-project.js";
import { modelSelectionSchema } from "./model-selection.js";
import type { CaptionsDetail, CaptionsSummary } from "./audio-studio-captions.js";

export type { CaptionsDetail, CaptionsSummary } from "./audio-studio-captions.js";
import {
  addNote as addArrangementNote,
  addSection as addArrangementSection,
  assertArrangement,
  moveSection as moveArrangementSection,
  removeSection as removeArrangementSection,
  setLyric as setArrangementLyric,
  setTempo as setArrangementTempo,
} from "./music-arrangement/index.js";
import type { Arrangement, BundleProvenance, TrackKind, UnsupportedOutput, ValidationIssue } from "./music-arrangement/index.js";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u);
const text = (max: number) => z.string().trim().min(1).max(max);
const absolutePath = z.string().min(2).max(4096).refine((value) => value.startsWith("/") && !value.includes("\0"), "an absolute path");
const jobId = id.optional();
const languageTag = z.string().trim().min(2).max(35).regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u, "a language tag such as en or fr-CA");

export const songEditSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("setTitle"), title: text(200) }).strict(),
  z.object({ type: z.literal("setTempo"), bpm: z.number().min(20).max(300) }).strict(),
  z.object({ type: z.literal("setKey"), tonic: z.string().min(1).max(3), mode: z.enum(["major", "minor"]) }).strict(),
  z.object({ type: z.literal("setTimeSignature"), beats: z.number().int().min(1).max(32), unit: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16)]) }).strict(),
  z.object({ type: z.literal("addSection"), name: text(80), bars: z.number().int().min(1).max(256), index: z.number().int().min(0).max(256).optional() }).strict(),
  z.object({ type: z.literal("moveSection"), sectionId: id, toIndex: z.number().int().min(0).max(256) }).strict(),
  z.object({ type: z.literal("removeSection"), sectionId: id }).strict(),
  z.object({ type: z.literal("setLyric"), sectionId: id, startBeat: z.number().min(0).max(8192), text: z.string().max(500) }).strict(),
  z.object({ type: z.literal("addTrack"), name: text(80), kind: z.enum(["melody", "bass", "chords", "drums", "vocal-notation"]), program: z.number().int().min(0).max(127) }).strict(),
  z
    .object({
      type: z.literal("addNote"),
      trackId: id,
      startBeat: z.number().min(0).max(65_536),
      durationBeats: z.number().gt(0).max(1024),
      pitch: z.number().int().min(0).max(127),
      velocity: z.number().int().min(1).max(127),
    })
    .strict(),
  z.object({ type: z.literal("removeNote"), trackId: id, index: z.number().int().min(0).max(20_000) }).strict(),
  z.object({ type: z.literal("addReference"), title: text(200), kind: z.enum(["lyrics", "melody", "audio", "style", "other"]), license: text(200), source: text(500) }).strict(),
  z.object({ type: z.literal("removeReference"), index: z.number().int().min(0).max(1000) }).strict(),
]);
export type SongEdit = z.infer<typeof songEditSchema>;

export const audioEditOperationSchema = z
  .object({
    type: z.enum(["cut", "silence", "fade-in", "fade-out", "gain"]),
    start: z.number().min(0).max(86_400).optional(),
    end: z.number().min(0).max(86_400).optional(),
    duration: z.number().gt(0).max(86_400).optional(),
    db: z.number().min(-96).max(48).optional(),
    curve: z.enum(["linear", "cosine"]).optional(),
  })
  .strict();
export type AudioEditOperationInput = z.infer<typeof audioEditOperationSchema>;

export const audioRoutesConfigSchema = z
  .object({
    version: z.literal(1),
    /** A local Python with the packages the routes need; Orvlet never installs into it. */
    python: absolutePath.optional(),
    models: z
      .object({
        musicgen: absolutePath.optional(),
        melRoformer: absolutePath.optional(),
        htdemucs: absolutePath.optional(),
        samAudio: absolutePath.optional(),
        deepFilterNet: absolutePath.optional(),
        whisper: absolutePath.optional(),
      })
      .strict()
      .default({}),
  })
  .strict();
export type AudioRoutesConfig = z.infer<typeof audioRoutesConfigSchema>;

export const audioStudioRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("routes") }).strict(),
  z.object({ kind: z.literal("saveRoutes"), config: audioRoutesConfigSchema }).strict(),
  z.object({ kind: z.literal("cancel"), jobId: id }).strict(),
  // Songs (row 1566)
  z.object({ kind: z.literal("listSongs") }).strict(),
  z.object({ kind: z.literal("createSong"), title: text(200) }).strict(),
  z.object({ kind: z.literal("readSong"), songId: id }).strict(),
  z.object({ kind: z.literal("editSong"), songId: id, expectedRev: z.number().int().min(1), edit: songEditSchema }).strict(),
  z
    .object({
      kind: z.literal("exportSong"),
      songId: id,
      routeId: z.enum(["notation-synth", "local-musicgen", "local-yue2"]),
      prompt: z.string().trim().max(500).optional(),
      seed: z.number().int().min(0).max(2_147_483_647).optional(),
      jobId,
    })
    .strict(),
  // Audio projects (row 1568)
  z.object({ kind: z.literal("listAudio") }).strict(),
  z.object({ kind: z.literal("createAudio"), name: text(120) }).strict(),
  z.object({ kind: z.literal("readAudio"), projectId: id }).strict(),
  z.object({ kind: z.literal("importAudio"), projectId: id, filePath: absolutePath, licenseName: text(200) }).strict(),
  z.object({ kind: z.literal("editAudio"), projectId: id, sourceId: id, operation: audioEditOperationSchema }).strict(),
  z.object({ kind: z.literal("undoAudio"), projectId: id, sourceId: id }).strict(),
  z.object({ kind: z.literal("redoAudio"), projectId: id, sourceId: id }).strict(),
  z
    .object({
      kind: z.literal("renderAudio"),
      projectId: id,
      sourceId: id,
      bitDepth: z.enum(["16", "24", "32f"]).default("16"),
      clipPolicy: z.enum(["error", "clamp", "normalize"]).default("error"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("separateAudio"),
      projectId: id,
      sourceId: id,
      routeId: z.enum(["mlx-mel-roformer", "torch-htdemucs", "mlx-sam-audio", "mlx-deepfilternet"]),
      stem: z.string().min(1).max(32).optional(),
      query: z.string().trim().min(1).max(200).optional(),
      jobId,
    })
    .strict(),
  // Dubbing (row 1569)
  z.object({ kind: z.literal("listDubs") }).strict(),
  z
    .object({
      kind: z.literal("createDub"),
      title: text(200),
      sourcePath: absolutePath,
      rightsStatement: z.string().trim().min(8).max(1000),
      targetLanguage: z.string().min(2).max(35),
    })
    .strict(),
  z.object({ kind: z.literal("readDub"), dubId: id }).strict(),
  z.object({ kind: z.literal("editDub"), dubId: id, expectedRev: z.number().int().min(1), project: dubbingProjectSchema }).strict(),
  z.object({ kind: z.literal("diarizationStatus") }).strict(),
  z.object({ kind: z.literal("installDiarization") }).strict(),
  z.object({ kind: z.literal("diarizeDub"), dubId: id, jobId }).strict(),
  z.object({ kind: z.literal("separateDubBackground"), dubId: id, jobId }).strict(),
  z.object({ kind: z.literal("renderDub"), dubId: id, checkIntelligibility: z.boolean().default(true), jobId }).strict(),
  // Timed source and translated captions (row 1492, specs/timed-translated-captions.md "In the app")
  z.object({ kind: z.literal("listCaptions") }).strict(),
  z
    .object({
      kind: z.literal("produceCaptions"),
      title: text(200),
      sourcePath: absolutePath,
      sourceLanguage: languageTag,
      targetLanguage: languageTag,
      /** A mid-stream target change: from the n-th caption (1-based) on, translate into this language. */
      change: z.object({ fromCaption: z.number().int().min(2).max(100_000), targetLanguage: languageTag }).strict().optional(),
      glossary: z.array(text(80)).max(50).default([]),
      /** The translation model, one of the workspace's configured models. */
      selection: modelSelectionSchema,
      jobId,
    })
    .strict(),
  z.object({ kind: z.literal("readCaptions"), captionsId: id }).strict(),
]);
export type AudioStudioRequest = z.input<typeof audioStudioRequestSchema>;
export type AudioStudioParsedRequest = z.output<typeof audioStudioRequestSchema>;

/** A route as the studio offers it: available only when its files and Python are configured. */
export interface AudioStudioRoute {
  id: string;
  area: "song" | "separation" | "restoration" | "dubbing";
  label: string;
  available: boolean;
  /** Why it is unavailable, or what it needs. */
  reason?: string;
  model?: string;
  license?: string;
  limits: string;
  stems?: string[];
  textGuided?: boolean;
  local: true;
}

export interface AudioStudioRoutesResponse {
  kind: "routes";
  configPath: string;
  config: AudioRoutesConfig;
  routes: AudioStudioRoute[];
}

export interface SongSummary {
  id: string;
  title: string;
  rev: number;
  updatedAt: string;
  exports: number;
  invalid?: string;
}

export interface SongExportSummary {
  id: string;
  createdAt: string;
  routeId: string;
  files: string[];
  /** The bundle re-opened: document valid and every hash matched. */
  verified: boolean;
  problems: string[];
  provenance?: BundleProvenance;
  audio?: { sampleRate: number; channels: number; frames: number; peak: number; rms: number; seconds: number };
}

export interface SongDetail {
  kind: "song";
  song: { id: string; rev: number; updatedAt: string };
  arrangement: Arrangement;
  durationSeconds: number;
  issues: ValidationIssue[];
  exports: SongExportSummary[];
  routes: AudioStudioRoute[];
  trackKinds: TrackKind[];
  /** Set by exportSong: the refusal, or the new export's unsupported outputs. */
  lastExport?: { ok: true; exportId: string; unsupportedOutputs: UnsupportedOutput[] } | { ok: false; code: string; message: string };
}

export interface AudioSourceView {
  id: string;
  label: string;
  file: string;
  sha256: string;
  sampleRate: number;
  channels: number;
  durationSeconds: number;
  license: string;
  origin: { kind: string; parent?: string; jobId?: string; route?: string; model?: string; stem?: string; query?: string; synthetic?: boolean; limits?: string };
  edits: Array<{ id: string; state: "active" | "undone"; type: string; summary: string }>;
}

export interface AudioProjectDetail {
  kind: "audio";
  project: { id: string; name: string; dir: string };
  sources: AudioSourceView[];
  jobs: Array<{ id: string; kind: string; state: string; source: string; route: string; outputs: string[] }>;
  renders: Array<{ file: string; sha256?: string }>;
  history: Array<{ seq: number; at: string; action: string; source?: string; detail?: unknown }>;
  routes: AudioStudioRoute[];
  /** The last job's report (separation) or render line, for the result panel. */
  lastResult?: { kind: "separate" | "render" | "edit" | "import"; message: string; report?: Record<string, unknown> };
}

export interface IntelligibilityReport {
  model: string;
  segments: Array<{ id: string; expected: string; heard: string; wordErrorRate: number; passed: boolean }>;
  meanWordErrorRate: number;
  /** A segment passes at a word error rate of at most this value. */
  threshold: number;
}

export interface DubDetail {
  kind: "dub";
  dub: { id: string; rev: number; updatedAt: string; sourceFile: string; stemFile?: string };
  project: DubbingProject;
  issues: ProjectIssue[];
  routes: AudioStudioRoute[];
  voices: Array<{ id: string; name: string; language?: string }>;
  diarization?: { speakers: number; segments: number; model: string; at: string };
  background?: { route: string; model: string; at: string; sha256: string };
  lastRender?: {
    at: string;
    mix: MixReport;
    rendered: readonly RenderedSegment[];
    files: string[];
    synthesisCalls: number;
    reusedSegmentIds: readonly string[];
    intelligibility?: IntelligibilityReport;
  };
}

export interface DiarizationStatusView {
  kind: "diarization";
  state: string;
  detail?: string;
}

export type AudioStudioResponse =
  | AudioStudioRoutesResponse
  | { kind: "cancelled"; cancelled: boolean }
  | { kind: "songs"; songs: SongSummary[] }
  | SongDetail
  | { kind: "audioProjects"; projects: Array<{ id: string; name: string; sources: number }> }
  | AudioProjectDetail
  | { kind: "dubs"; dubs: Array<{ id: string; title: string; rev: number; segments: number }> }
  | DubDetail
  | DiarizationStatusView
  | { kind: "captions"; captions: CaptionsSummary[] }
  | CaptionsDetail;

// ---------------------------------------------------------------------------------------------
// Song edits (pure): every edit returns a new validated arrangement or throws with the reason.

const slug = (name: string, taken: ReadonlySet<string>, fallback: string): string => {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40) || fallback;
  let candidate = base;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${base}-${n}`;
  return candidate;
};

export function applySongEdit(a: Arrangement, edit: SongEdit): Arrangement {
  switch (edit.type) {
    case "setTitle":
      return assertArrangement({ ...structuredClone(a), title: edit.title });
    case "setTempo":
      return setArrangementTempo(a, edit.bpm);
    case "setKey":
      return assertArrangement({ ...structuredClone(a), key: { tonic: edit.tonic, mode: edit.mode } });
    case "setTimeSignature":
      return assertArrangement({ ...structuredClone(a), timeSignature: { beats: edit.beats, unit: edit.unit } });
    case "addSection":
      return addArrangementSection(a, { id: slug(edit.name, new Set(a.sections.map((s) => s.id)), "section"), name: edit.name, bars: edit.bars }, edit.index ?? a.sections.length);
    case "moveSection":
      return moveArrangementSection(a, edit.sectionId, edit.toIndex);
    case "removeSection":
      return removeArrangementSection(a, edit.sectionId);
    case "setLyric":
      return setArrangementLyric(a, edit.sectionId, edit.startBeat, edit.text);
    case "addTrack": {
      const out = structuredClone(a);
      out.tracks.push({ id: slug(edit.name, new Set(a.tracks.map((t) => t.id)), "track"), name: edit.name, kind: edit.kind, program: edit.program, notes: [] });
      return assertArrangement(out);
    }
    case "addNote":
      return addArrangementNote(a, edit.trackId, { startBeat: edit.startBeat, durationBeats: edit.durationBeats, pitch: edit.pitch, velocity: edit.velocity });
    case "removeNote": {
      const out = structuredClone(a);
      const track = out.tracks.find((t) => t.id === edit.trackId);
      if (!track) throw new Error(`Unknown track ${edit.trackId}`);
      if (edit.index >= track.notes.length) throw new Error(`Track ${edit.trackId} has no note ${edit.index + 1}.`);
      track.notes.splice(edit.index, 1);
      return assertArrangement(out);
    }
    case "addReference": {
      const out = structuredClone(a);
      out.references.push({ title: edit.title, kind: edit.kind, license: edit.license, source: edit.source });
      return assertArrangement(out);
    }
    case "removeReference": {
      const out = structuredClone(a);
      if (edit.index >= out.references.length) throw new Error(`There is no reference ${edit.index + 1}.`);
      out.references.splice(edit.index, 1);
      return assertArrangement(out);
    }
  }
}

/** The text prompt a text-to-music route receives for this arrangement (recorded in provenance). */
export function songPrompt(a: Arrangement, extra?: string): string {
  const styles = a.references.filter((r) => r.kind === "style").map((r) => r.title);
  const parts = [
    `${a.title}: instrumental`,
    `${Math.round(a.bpm)} BPM`,
    `${a.key.tonic} ${a.key.mode}`,
    `${a.timeSignature.beats}/${a.timeSignature.unit} time`,
    a.sections.length > 0 ? `sections ${a.sections.map((s) => s.name).join(", ")}` : "",
    a.tracks.length > 0 ? `instruments ${[...new Set(a.tracks.map((t) => t.kind === "vocal-notation" ? "lead melody" : t.kind))].join(", ")}` : "",
    styles.length > 0 ? `style ${styles.join(", ")}` : "",
    extra?.trim() ?? "",
  ];
  return parts.filter(Boolean).join(", ").slice(0, 500);
}

/** A new arrangement for a song the user just created. */
export function newSongArrangement(title: string): Arrangement {
  return assertArrangement({
    schemaVersion: 1,
    title,
    bpm: 100,
    key: { tonic: "C", mode: "major" },
    timeSignature: { beats: 4, unit: 4 },
    sections: [{ id: "verse", name: "Verse", bars: 4 }],
    tracks: [
      { id: "melody", name: "Melody", kind: "melody", program: 0, notes: [] },
      { id: "bass", name: "Bass", kind: "bass", program: 33, notes: [] },
      { id: "drums", name: "Drums", kind: "drums", program: 0, notes: [] },
    ],
    lyrics: [],
    references: [],
  });
}

/** Word error rate of `heard` against `expected` (normalized words, Levenshtein distance / expected words). */
export function wordErrorRate(expected: string, heard: string): number {
  const words = (value: string) => value.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s']/gu, " ").split(/\s+/u).filter(Boolean);
  const e = words(expected);
  const h = words(heard);
  if (e.length === 0) return h.length === 0 ? 0 : 1;
  const row = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= e.length; i += 1) {
    let diagonal = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= h.length; j += 1) {
      const above = row[j] as number;
      row[j] = Math.min(above + 1, (row[j - 1] as number) + 1, diagonal + (e[i - 1] === h[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return Number(((row[h.length] as number) / e.length).toFixed(3));
}
