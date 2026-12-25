export type TrackKind = "melody" | "bass" | "chords" | "drums" | "vocal-notation";
export const TRACK_KINDS: readonly TrackKind[] = ["melody", "bass", "chords", "drums", "vocal-notation"];

export interface ArrangementNote {
  /** Beats from the song start. */
  startBeat: number;
  durationBeats: number;
  /** MIDI note number 0-127 (drums use General MIDI percussion numbers). */
  pitch: number;
  velocity: number;
}

export interface ArrangementSection {
  id: string;
  name: string;
  bars: number;
}

export interface ArrangementTrack {
  id: string;
  name: string;
  kind: TrackKind;
  program: number;
  notes: ArrangementNote[];
}

export interface ArrangementLyric {
  sectionId: string;
  /** Beats from the start of the section. */
  startBeat: number;
  text: string;
}

export interface ArrangementReference {
  title: string;
  kind: "lyrics" | "melody" | "audio" | "style" | "other";
  license: string;
  source: string;
}

export interface Arrangement {
  schemaVersion: 1;
  title: string;
  bpm: number;
  key: { tonic: string; mode: "major" | "minor" };
  timeSignature: { beats: number; unit: 2 | 4 | 8 | 16 };
  sections: ArrangementSection[];
  tracks: ArrangementTrack[];
  lyrics: ArrangementLyric[];
  references: ArrangementReference[];
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationResult =
  | { ok: true; arrangement: Arrangement }
  | { ok: false; issues: ValidationIssue[] };

export type RouteKind = "notation-synth" | "local-model" | "external-provider";

export interface RouteIdentity {
  kind: RouteKind;
  modelId: string;
  revision?: string;
}

export interface RouteQualification {
  route: RouteIdentity;
  maxDurationSeconds: number;
  input: "instrumental" | "lyrics" | "either";
  returnsStems: boolean;
  returnsVocals: boolean;
}

export type RenderRefusal =
  | { code: "route-not-qualified"; message: string }
  | { code: "duration-exceeds-route-limit"; message: string; limitSeconds: number; durationSeconds: number }
  | { code: "route-limit"; message: string }
  | { code: "lyrics-not-accepted"; message: string }
  | { code: "lyrics-required"; message: string };

export interface UnsupportedOutput {
  output: string;
  reason: string;
}

export interface BundleFile {
  name: string;
  bytes: Uint8Array;
}

export interface BundleProvenance {
  schemaVersion: 1;
  route: RouteIdentity;
  source: "notation-render" | "model-generation";
  performedVocals: boolean;
  durationSeconds: number;
  sampleRate: number;
  limits: { maxDurationSeconds: number; maxTracks: number; maxNotesPerTrack: number };
  unsupportedOutputs: UnsupportedOutput[];
  documentSha256: string;
  files: Record<string, string>;
  /** MusicXML export summary (quantization and voice splitting), when song.musicxml is in the bundle. */
  notation?: {
    format: "musicxml-4.0-partwise";
    parts: number;
    measures: number;
    notes: number;
    quantizedNotes: number;
    tiedNotes: number;
    shortenedNotes: number;
    lyricLines: number;
  };
  /** What the model route was asked for and what it ran (model routes only). */
  generation?: {
    prompt: string;
    seed: number;
    sampleRate: number;
    seconds: number;
    weightsSha256: string;
    helperSha256: string;
    license: string;
  };
}
