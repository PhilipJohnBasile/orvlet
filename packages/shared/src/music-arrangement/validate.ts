import { TRACK_KINDS, type Arrangement, type ValidationIssue, type ValidationResult } from "./types.js";
import { beatsPerBar, totalBeats } from "./timing.js";

export const ARRANGEMENT_LIMITS = { maxSections: 128, maxTracks: 16, maxNotesPerTrack: 20_000, maxLyrics: 4_000, maxBars: 256 } as const;
const TONICS = new Set(["C", "C#", "Db", "D", "D#", "Eb", "E", "F", "F#", "Gb", "G", "G#", "Ab", "A", "A#", "Bb", "B"]);
const ID = /^[A-Za-z0-9_-]{1,64}$/;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const int = (v: unknown, lo: number, hi: number): v is number => num(v) && Number.isInteger(v) && v >= lo && v <= hi;
const str = (v: unknown, max = 500): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max;

/** Runtime validation of untrusted input (a file, a model reply, an RPC). Never throws. */
export function validateArrangement(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  const bad = (path: string, message: string) => issues.push({ path, message });
  if (!isRec(input)) return { ok: false, issues: [{ path: "", message: "arrangement must be an object" }] };
  if (input.schemaVersion !== 1) bad("schemaVersion", "must be 1");
  if (!str(input.title, 200)) bad("title", "required, at most 200 characters");
  if (!num(input.bpm) || input.bpm < 20 || input.bpm > 300) bad("bpm", "must be between 20 and 300");
  const key = input.key;
  if (!isRec(key) || typeof key.tonic !== "string" || !TONICS.has(key.tonic) || (key.mode !== "major" && key.mode !== "minor")) {
    bad("key", "tonic must be a note name and mode major or minor");
  }
  const ts = input.timeSignature;
  if (!isRec(ts) || !int(ts.beats, 1, 32) || ![2, 4, 8, 16].includes(ts.unit as number)) {
    bad("timeSignature", "beats 1-32 and unit 2, 4, 8 or 16");
  }
  const sectionIds = new Set<string>();
  if (!Array.isArray(input.sections) || input.sections.length > ARRANGEMENT_LIMITS.maxSections) {
    bad("sections", `array of at most ${ARRANGEMENT_LIMITS.maxSections}`);
  } else {
    input.sections.forEach((s: unknown, i) => {
      if (!isRec(s) || typeof s.id !== "string" || !ID.test(s.id)) return bad(`sections[${i}].id`, "id must be 1-64 of A-Za-z0-9_-");
      if (sectionIds.has(s.id)) bad(`sections[${i}].id`, "duplicate section id");
      sectionIds.add(s.id);
      if (!str(s.name, 80)) bad(`sections[${i}].name`, "required");
      if (!int(s.bars, 1, ARRANGEMENT_LIMITS.maxBars)) bad(`sections[${i}].bars`, "integer 1-256");
    });
  }
  const sectionsOk = issues.length === 0;
  const end = sectionsOk ? totalBeats(input as unknown as Arrangement) : Number.POSITIVE_INFINITY;
  const bar = sectionsOk ? beatsPerBar(input as unknown as Arrangement) : 0;
  const trackIds = new Set<string>();
  if (!Array.isArray(input.tracks) || input.tracks.length > ARRANGEMENT_LIMITS.maxTracks) {
    bad("tracks", `array of at most ${ARRANGEMENT_LIMITS.maxTracks}`);
  } else {
    input.tracks.forEach((t: unknown, i) => {
      const p = `tracks[${i}]`;
      if (!isRec(t) || typeof t.id !== "string" || !ID.test(t.id)) return bad(`${p}.id`, "id must be 1-64 of A-Za-z0-9_-");
      if (trackIds.has(t.id)) bad(`${p}.id`, "duplicate track id");
      trackIds.add(t.id);
      if (!str(t.name, 80)) bad(`${p}.name`, "required");
      if (!TRACK_KINDS.includes(t.kind as never)) bad(`${p}.kind`, `one of ${TRACK_KINDS.join(", ")}`);
      if (!int(t.program, 0, 127)) bad(`${p}.program`, "integer 0-127");
      if (!Array.isArray(t.notes) || t.notes.length > ARRANGEMENT_LIMITS.maxNotesPerTrack) {
        return bad(`${p}.notes`, `array of at most ${ARRANGEMENT_LIMITS.maxNotesPerTrack}`);
      }
      t.notes.forEach((n: unknown, j) => {
        const q = `${p}.notes[${j}]`;
        if (!isRec(n)) return bad(q, "must be an object");
        if (!num(n.startBeat) || n.startBeat < 0) bad(`${q}.startBeat`, "must be >= 0");
        if (!num(n.durationBeats) || n.durationBeats <= 0 || n.durationBeats > 64 * Math.max(bar, 1)) bad(`${q}.durationBeats`, "must be > 0 and within 64 bars");
        if (!int(n.pitch, 0, 127)) bad(`${q}.pitch`, "integer 0-127");
        if (!int(n.velocity, 1, 127)) bad(`${q}.velocity`, "integer 1-127");
        if (num(n.startBeat) && num(n.durationBeats) && n.startBeat + n.durationBeats > end + 1e-9) bad(`${q}`, "note ends after the last section");
      });
    });
  }
  if (!Array.isArray(input.lyrics) || input.lyrics.length > ARRANGEMENT_LIMITS.maxLyrics) {
    bad("lyrics", `array of at most ${ARRANGEMENT_LIMITS.maxLyrics}`);
  } else {
    input.lyrics.forEach((l: unknown, i) => {
      const p = `lyrics[${i}]`;
      if (!isRec(l)) return bad(p, "must be an object");
      if (typeof l.sectionId !== "string" || !sectionIds.has(l.sectionId)) bad(`${p}.sectionId`, "unknown section");
      if (!num(l.startBeat) || l.startBeat < 0) bad(`${p}.startBeat`, "must be >= 0");
      if (typeof l.text !== "string" || l.text.length > 500) bad(`${p}.text`, "string of at most 500 characters");
      else if (sectionsOk && typeof l.sectionId === "string" && num(l.startBeat)) {
        const s = (input.sections as Array<{ id: string; bars: number }>).find((x) => x.id === l.sectionId);
        if (s && l.startBeat >= s.bars * bar) bad(`${p}.startBeat`, "falls after the end of its section");
      }
    });
  }
  if (!Array.isArray(input.references) || input.references.length > 200) bad("references", "array of at most 200");
  else {
    input.references.forEach((r: unknown, i) => {
      const p = `references[${i}]`;
      if (!isRec(r)) return bad(p, "must be an object");
      if (!str(r.title, 200)) bad(`${p}.title`, "required");
      if (!str(r.license, 200)) bad(`${p}.license`, "a license is required; unlicensed material cannot be filed as a licensed reference");
      if (typeof r.source !== "string" || r.source.length > 500) bad(`${p}.source`, "string");
      if (!["lyrics", "melody", "audio", "style", "other"].includes(r.kind as string)) bad(`${p}.kind`, "unknown kind");
    });
  }
  return issues.length === 0 ? { ok: true, arrangement: input as unknown as Arrangement } : { ok: false, issues };
}

export function assertArrangement(input: unknown): Arrangement {
  const r = validateArrangement(input);
  if (!r.ok) throw new Error(`Invalid arrangement: ${r.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
  return r.arrangement;
}
