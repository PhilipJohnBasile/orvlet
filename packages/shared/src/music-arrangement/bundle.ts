import { exportMidi, parseMidi } from "./midi.js";
import { exportMusicXml } from "./musicxml.js";
import { frameCount, parseWav, renderTrack, SAMPLE_RATE, toPcm16Wav } from "./render.js";
import { admitRender, NOTATION_SYNTH_ROUTE } from "./routes.js";
import { durationSeconds } from "./timing.js";
import { ARRANGEMENT_LIMITS, validateArrangement } from "./validate.js";
import type { Arrangement, BundleFile, BundleProvenance, RenderRefusal, RouteIdentity, RouteQualification } from "./types.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
export const DOC_FILE = "song.orvlet-song.json";
export const MIDI_FILE = "song.mid";
export const WAV_FILE = "song.wav";
export const PROVENANCE_FILE = "provenance.json";
export const MUSICXML_FILE = "song.musicxml";

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type ExportResult = { ok: true; files: BundleFile[]; provenance: BundleProvenance } | { ok: false; refusal: RenderRefusal };

export interface ExportOptions {
  route?: RouteIdentity;
  qualifications?: readonly RouteQualification[];
  /** WAV bytes a qualified model route produced; required for any route other than the notation synthesiser. */
  generatedAudio?: Uint8Array;
  /** The request and run record of a model route, kept in provenance.json. */
  generation?: NonNullable<BundleProvenance["generation"]>;
  /** Writes song.musicxml (default true). */
  musicXml?: boolean;
}

const safe = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "_");

export async function exportBundle(a: Arrangement, options: ExportOptions = {}): Promise<ExportResult> {
  const route = options.route ?? NOTATION_SYNTH_ROUTE.route;
  const decision = admitRender(a, route, options.qualifications);
  if (!decision.ok) return decision;
  const q = decision.qualification;
  const files: BundleFile[] = [{ name: DOC_FILE, bytes: enc.encode(`${JSON.stringify(a, null, 2)}\n`) }, { name: MIDI_FILE, bytes: exportMidi(a) }];
  const notation = options.musicXml === false ? undefined : exportMusicXml(a);
  if (notation) files.push({ name: MUSICXML_FILE, bytes: enc.encode(notation.xml) });
  const synth = q.route.kind === "notation-synth";
  if (synth) {
    const frames = frameCount(a);
    const mix = new Float32Array(frames);
    for (const t of a.tracks) {
      const stem = renderTrack(a, t, frames);
      for (let i = 0; i < frames; i++) mix[i]! += stem[i]!;
      files.push({ name: `stems/${safe(t.id)}.wav`, bytes: toPcm16Wav(stem) });
    }
    files.push({ name: WAV_FILE, bytes: toPcm16Wav(mix) });
  } else {
    if (!options.generatedAudio) return { ok: false, refusal: { code: "route-not-qualified", message: "A model route needs the audio it generated; none was supplied." } };
    parseWav(options.generatedAudio);
    files.push({ name: WAV_FILE, bytes: options.generatedAudio });
  }
  const hashes: Record<string, string> = {};
  for (const f of files) hashes[f.name] = await sha256Hex(f.bytes);
  const provenance: BundleProvenance = {
    schemaVersion: 1,
    route: q.route,
    source: synth ? "notation-render" : "model-generation",
    performedVocals: !synth && q.returnsVocals && a.lyrics.length > 0,
    durationSeconds: durationSeconds(a),
    sampleRate: SAMPLE_RATE,
    limits: { maxDurationSeconds: q.maxDurationSeconds, maxTracks: ARRANGEMENT_LIMITS.maxTracks, maxNotesPerTrack: ARRANGEMENT_LIMITS.maxNotesPerTrack },
    unsupportedOutputs: decision.unsupportedOutputs,
    documentSha256: hashes[DOC_FILE]!,
    files: hashes,
    ...(notation
      ? {
          notation: {
            format: "musicxml-4.0-partwise" as const,
            parts: notation.report.parts,
            measures: notation.report.measures,
            notes: notation.report.notes,
            quantizedNotes: notation.report.quantizedNotes,
            tiedNotes: notation.report.tiedNotes,
            shortenedNotes: notation.report.shortenedNotes,
            lyricLines: notation.report.lyricLines,
          },
        }
      : {}),
    ...(!synth && options.generation ? { generation: options.generation } : {}),
  };
  files.push({ name: PROVENANCE_FILE, bytes: enc.encode(`${JSON.stringify(provenance, null, 2)}\n`) });
  return { ok: true, files, provenance };
}

export type OpenResult =
  | { ok: true; arrangement: Arrangement; provenance: BundleProvenance; audio: ReturnType<typeof parseWav>; midi: ReturnType<typeof parseMidi> }
  | { ok: false; problems: string[] };

/** Re-validates the document and recomputes every hash; a bundle whose files changed is refused. */
export async function openBundle(files: ReadonlyMap<string, Uint8Array>): Promise<OpenResult> {
  const problems: string[] = [];
  const need = (n: string) => {
    const f = files.get(n);
    if (!f) problems.push(`missing ${n}`);
    return f;
  };
  const docBytes = need(DOC_FILE), provBytes = need(PROVENANCE_FILE), wav = need(WAV_FILE), mid = need(MIDI_FILE);
  if (!docBytes || !provBytes || !wav || !mid) return { ok: false, problems };
  let provenance: BundleProvenance;
  try { provenance = JSON.parse(dec.decode(provBytes)) as BundleProvenance; } catch { return { ok: false, problems: ["provenance.json is not JSON"] }; }
  for (const [name, hash] of Object.entries(provenance.files ?? {})) {
    const f = files.get(name);
    if (!f) problems.push(`missing ${name}`);
    else if ((await sha256Hex(f)) !== hash) problems.push(`${name} no longer matches its recorded SHA-256`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(dec.decode(docBytes)); } catch { problems.push(`${DOC_FILE} is not JSON`); }
  const v = validateArrangement(parsed);
  if (!v.ok) problems.push(...v.issues.map((i) => `${DOC_FILE} ${i.path}: ${i.message}`));
  if (problems.length > 0 || !v.ok) return { ok: false, problems };
  try {
    return { ok: true, arrangement: v.arrangement, provenance, audio: parseWav(wav), midi: parseMidi(mid) };
  } catch (e) {
    return { ok: false, problems: [e instanceof Error ? e.message : String(e)] };
  }
}
