// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Songs in the audio studio (specs/audio-studio.md, "Songs"; row 1566): edit the arrangement
// (tempo, key, meter, sections, lyrics, notes, licensed references) and export it with the notation
// synthesizer or a qualified local model route. Each export shows its verified provenance.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { AudioStudioRoutesResponse, SongDetail, SongEdit, SongSummary } from "@orvlet/shared/audio-studio";
import { arrangementToYueAbc } from "@orvlet/shared/music-arrangement";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { CommitInput, fieldClass } from "./MovieControls.js";
import { createRevisionEditQueue } from "./revisionEditQueue.js";
import { studioJobId, type AudioStudioCalls } from "./useAudioStudio.js";

const TONICS = ["C", "C#", "Db", "D", "Eb", "E", "F", "F#", "Gb", "G", "Ab", "A", "Bb", "B"];
const NOTE_LIST_LIMIT = 24;

export function AudioStudioSongs({ studio, routesVersion }: { studio: AudioStudioCalls; routesVersion: AudioStudioRoutesResponse | null }) {
  const [songs, setSongs] = useState<SongSummary[]>([]);
  const [songId, setSongId] = useState("");
  const [detail, setDetail] = useState<SongDetail | null>(null);
  const [newTitle, setNewTitle] = useState("Untitled song");
  const [section, setSection] = useState({ name: "Chorus", bars: "4" });
  const [lyric, setLyric] = useState({ sectionId: "", beat: "0", text: "" });
  const [track, setTrack] = useState({ name: "Pad", kind: "chords", program: "48" });
  const [note, setNote] = useState({ trackId: "", start: "0", duration: "1", pitch: "60", velocity: "90" });
  const [reference, setReference] = useState({ title: "", kind: "style", license: "", source: "" });
  const [routeId, setRouteId] = useState<"notation-synth" | "local-musicgen" | "local-yue2">("notation-synth");
  const [prompt, setPrompt] = useState("");
  const [seed, setSeed] = useState("1566");

  const refresh = useCallback(async () => {
    const listed = await studio.call<{ kind: "songs"; songs: SongSummary[] }>({ kind: "listSongs" }, { quiet: true });
    if (!listed) return;
    setSongs(listed.songs);
    setSongId((current) => (listed.songs.some((entry) => entry.id === current) ? current : listed.songs.find((entry) => !entry.invalid)?.id ?? ""));
  }, [studio.call]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!songId) {
      setDetail(null);
      return;
    }
    let active = true;
    void studio.call<SongDetail>({ kind: "readSong", songId }).then((read) => active && read && setDetail(read));
    return () => {
      active = false;
    };
  }, [songId, studio.call, routesVersion]);

  // Edits wait for each other and name the revision the previous edit returned (revisionEditQueue.ts).
  const edits = useMemo(
    () =>
      createRevisionEditQueue<SongDetail, SongEdit>(
        (current, change) => studio.call<SongDetail>({ kind: "editSong", songId: current.song.id, expectedRev: current.song.rev, edit: change }),
        setDetail,
      ),
    [studio.call],
  );
  useEffect(() => edits.set(detail), [edits, detail]);
  const edit = async (change: SongEdit) => {
    const next = await edits.edit(change);
    // The song list shows titles; a rename refreshes it.
    if (next && change.type === "setTitle") void refresh();
    return next;
  };
  const create = async () => {
    const created = await studio.call<SongDetail>({ kind: "createSong", title: newTitle });
    if (!created) return;
    await refresh();
    setSongId(created.song.id);
    setDetail(created);
  };
  const exportSong = async () => {
    if (!detail) return;
    const seedNumber = Number(seed);
    const next = await studio.call<SongDetail>({
      kind: "exportSong",
      songId: detail.song.id,
      routeId,
      ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
      ...(Number.isInteger(seedNumber) && seedNumber >= 0 ? { seed: seedNumber } : {}),
      jobId: studioJobId(),
    });
    if (next) setDetail(next);
    void refresh();
  };

  const a = detail?.arrangement;
  const songRoutes = detail?.routes ?? [];
  const route = songRoutes.find((entry) => entry.id === routeId);
  return (
    <div className="space-y-1" data-testid="audio-songs">
      <div className="flex flex-wrap items-center gap-1">
        <Select value={toSelectValue(songId)} onValueChange={(value) => setSongId(fromSelectValue(value))}>
          <SelectTrigger aria-label="Song" data-testid="song-select" className="justify-between">
            <SelectValue placeholder="No songs" />
          </SelectTrigger>
          <SelectContent>
            {songs.length === 0 ? <SelectItem value={toSelectValue("")}>No songs</SelectItem> : null}
            {songs.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {entry.invalid ? `${entry.title} (unreadable)` : `${entry.title} (${entry.exports} exports)`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <input aria-label="New song title" className={`${fieldClass} w-40`} value={newTitle} onChange={(event) => setNewTitle(event.target.value)} data-testid="song-new-title" />
        <Button size="xs" variant="outline" disabled={studio.busy} onClick={() => void create()} data-testid="song-create">
          New song
        </Button>
      </div>
      {a && detail ? (
        <>
          <div className="flex flex-wrap items-center gap-1">
            <CommitInput label="Song title" testId="song-title" value={a.title} className="w-48" onCommit={(title) => void edit({ type: "setTitle", title })} />
            <span>BPM</span>
            <CommitInput label="Tempo" testId="song-bpm" type="number" value={String(a.bpm)} className="w-16" onCommit={(value) => void edit({ type: "setTempo", bpm: Number(value) })} />
            <Select value={toSelectValue(a.key.tonic)} onValueChange={(value) => void edit({ type: "setKey", tonic: fromSelectValue(value), mode: a.key.mode })}>
              <SelectTrigger aria-label="Key" data-testid="song-key" className="justify-between">
                <SelectValue placeholder="Select a key" />
              </SelectTrigger>
              <SelectContent>
                {TONICS.map((tonic) => (
                  <SelectItem key={tonic} value={tonic}>
                    {tonic}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={toSelectValue(a.key.mode)} onValueChange={(value) => void edit({ type: "setKey", tonic: a.key.tonic, mode: fromSelectValue(value) as "major" | "minor" })}>
              <SelectTrigger aria-label="Mode" data-testid="song-mode" className="justify-between">
                <SelectValue placeholder="Select a mode" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="major">major</SelectItem>
                <SelectItem value="minor">minor</SelectItem>
              </SelectContent>
            </Select>
            <CommitInput label="Beats per bar" testId="song-beats" type="number" value={String(a.timeSignature.beats)} className="w-12" onCommit={(value) => void edit({ type: "setTimeSignature", beats: Number(value), unit: a.timeSignature.unit })} />
            <span>/</span>
            <Select value={toSelectValue(String(a.timeSignature.unit))} onValueChange={(value) => void edit({ type: "setTimeSignature", beats: a.timeSignature.beats, unit: Number(fromSelectValue(value)) as 2 | 4 | 8 | 16 })}>
              <SelectTrigger aria-label="Beat unit" data-testid="song-unit" className="justify-between">
                <SelectValue placeholder="Select a beat unit" />
              </SelectTrigger>
              <SelectContent>
                {[2, 4, 8, 16].map((unit) => (
                  <SelectItem key={unit} value={String(unit)}>
                    {unit}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span className="text-foreground-subtle" data-testid="song-duration">
              {detail.durationSeconds.toFixed(1)} s, revision {detail.song.rev}
            </span>
          </div>

          <div className="space-y-0.5" data-testid="song-sections">
            <span className="text-foreground-subtle">Sections</span>
            {a.sections.map((entry, index) => (
              <div key={entry.id} className="flex flex-wrap items-center gap-1" data-testid="song-section" data-section-id={entry.id}>
                <span className="w-32">{entry.name}</span>
                <span className="text-foreground-subtle">{entry.bars} bars</span>
                <Button size="xs" variant="outline" disabled={studio.busy || index === 0} onClick={() => void edit({ type: "moveSection", sectionId: entry.id, toIndex: index - 1 })} data-testid="song-section-up">
                  Up
                </Button>
                <Button size="xs" variant="outline" disabled={studio.busy || a.sections.length === 1} onClick={() => void edit({ type: "removeSection", sectionId: entry.id })} data-testid="song-section-remove">
                  Remove
                </Button>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-1">
              <input aria-label="Section name" data-testid="song-section-name" className={`${fieldClass} w-28`} value={section.name} onChange={(event) => setSection({ ...section, name: event.target.value })} />
              <input aria-label="Section bars" data-testid="song-section-bars" type="number" className={`${fieldClass} w-14`} value={section.bars} onChange={(event) => setSection({ ...section, bars: event.target.value })} />
              <Button size="xs" variant="outline" disabled={studio.busy || !section.name.trim()} onClick={() => void edit({ type: "addSection", name: section.name.trim(), bars: Number(section.bars) })} data-testid="song-section-add">
                Add section
              </Button>
            </div>
          </div>

          <div className="space-y-0.5" data-testid="song-lyrics">
            <span className="text-foreground-subtle">Lyrics</span>
            {a.lyrics.map((entry) => (
              <div key={`${entry.sectionId}-${entry.startBeat}`} className="text-ui-xs" data-testid="song-lyric">
                {a.sections.find((s) => s.id === entry.sectionId)?.name ?? entry.sectionId} beat {entry.startBeat}: {entry.text}
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-1">
              <Select value={toSelectValue(lyric.sectionId || a.sections[0]?.id || "")} onValueChange={(value) => setLyric({ ...lyric, sectionId: fromSelectValue(value) })}>
                <SelectTrigger aria-label="Lyric section" data-testid="song-lyric-section" className="justify-between">
                  <SelectValue placeholder="Select a lyric section" />
                </SelectTrigger>
                <SelectContent>
                  {a.sections.map((entry) => (
                    <SelectItem key={entry.id} value={entry.id}>
                      {entry.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <input aria-label="Lyric beat" data-testid="song-lyric-beat" type="number" className={`${fieldClass} w-14`} value={lyric.beat} onChange={(event) => setLyric({ ...lyric, beat: event.target.value })} />
              <input aria-label="Lyric text" data-testid="song-lyric-text" className={`${fieldClass} w-64`} value={lyric.text} onChange={(event) => setLyric({ ...lyric, text: event.target.value })} />
              <Button
                size="xs"
                variant="outline"
                disabled={studio.busy}
                data-testid="song-lyric-set"
                onClick={() => void edit({ type: "setLyric", sectionId: lyric.sectionId || a.sections[0]?.id || "", startBeat: Number(lyric.beat), text: lyric.text })}
              >
                Set lyric
              </Button>
            </div>
          </div>

          <div className="space-y-0.5" data-testid="song-tracks">
            <span className="text-foreground-subtle">Tracks and notes (beats from the song start, MIDI pitch)</span>
            {a.tracks.map((entry) => (
              <div key={entry.id} className="text-ui-xs" data-testid="song-track" data-track-id={entry.id}>
                <span className="font-medium">{entry.name}</span> <span className="text-foreground-subtle">({entry.kind}, {entry.notes.length} notes)</span>
                <div className="flex flex-wrap gap-0.5">
                  {entry.notes.slice(0, NOTE_LIST_LIMIT).map((n, index) => (
                    <Button key={`${n.startBeat}-${n.pitch}-${index}`} size="xs" variant="outline" title="Remove this note" data-testid="song-note" disabled={studio.busy} onClick={() => void edit({ type: "removeNote", trackId: entry.id, index })}>
                      {`${n.pitch}@${n.startBeat}+${n.durationBeats}`}
                    </Button>
                  ))}
                  {entry.notes.length > NOTE_LIST_LIMIT ? <span className="text-foreground-subtle">and {entry.notes.length - NOTE_LIST_LIMIT} more</span> : null}
                </div>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-1">
              <Select value={toSelectValue(note.trackId || a.tracks[0]?.id || "")} onValueChange={(value) => setNote({ ...note, trackId: fromSelectValue(value) })}>
                <SelectTrigger aria-label="Note track" data-testid="song-note-track" className="justify-between">
                  <SelectValue placeholder="Select a note track" />
                </SelectTrigger>
                <SelectContent>
                  {a.tracks.map((entry) => (
                    <SelectItem key={entry.id} value={entry.id}>
                      {entry.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {(["start", "duration", "pitch", "velocity"] as const).map((field) => (
                <input key={field} aria-label={`Note ${field}`} data-testid={`song-note-${field}`} type="number" className={`${fieldClass} w-14`} value={note[field]} onChange={(event) => setNote({ ...note, [field]: event.target.value })} />
              ))}
              <Button
                size="xs"
                variant="outline"
                disabled={studio.busy || a.tracks.length === 0}
                data-testid="song-note-add"
                onClick={() =>
                  void edit({ type: "addNote", trackId: note.trackId || a.tracks[0]!.id, startBeat: Number(note.start), durationBeats: Number(note.duration), pitch: Number(note.pitch), velocity: Number(note.velocity) })
                }
              >
                Add note
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <input aria-label="Track name" data-testid="song-track-name" className={`${fieldClass} w-24`} value={track.name} onChange={(event) => setTrack({ ...track, name: event.target.value })} />
              <Select value={toSelectValue(track.kind)} onValueChange={(value) => setTrack({ ...track, kind: fromSelectValue(value) })}>
                <SelectTrigger aria-label="Track kind" data-testid="song-track-kind" className="justify-between">
                  <SelectValue placeholder="Select a track kind" />
                </SelectTrigger>
                <SelectContent>
                  {detail.trackKinds.map((kind) => (
                    <SelectItem key={kind} value={kind}>
                      {kind}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <input aria-label="Track program" data-testid="song-track-program" type="number" className={`${fieldClass} w-14`} value={track.program} onChange={(event) => setTrack({ ...track, program: event.target.value })} />
              <Button
                size="xs"
                variant="outline"
                disabled={studio.busy || !track.name.trim()}
                data-testid="song-track-add"
                onClick={() => void edit({ type: "addTrack", name: track.name.trim(), kind: track.kind as SongDetail["trackKinds"][number], program: Number(track.program) })}
              >
                Add track
              </Button>
            </div>
          </div>

          <div className="space-y-0.5" data-testid="song-references">
            <span className="text-foreground-subtle">Licensed references (recorded, never fetched)</span>
            {a.references.map((entry, index) => (
              <div key={`${entry.title}-${index}`} className="flex flex-wrap items-center gap-1 text-ui-xs" data-testid="song-reference">
                <span>
                  {entry.title} ({entry.kind}, {entry.license}, {entry.source})
                </span>
                <Button size="xs" variant="outline" disabled={studio.busy} onClick={() => void edit({ type: "removeReference", index })}>
                  Remove
                </Button>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-1">
              <input aria-label="Reference title" data-testid="song-reference-title" className={`${fieldClass} w-40`} value={reference.title} onChange={(event) => setReference({ ...reference, title: event.target.value })} />
              <Select value={toSelectValue(reference.kind)} onValueChange={(value) => setReference({ ...reference, kind: fromSelectValue(value) })}>
                <SelectTrigger aria-label="Reference kind" data-testid="song-reference-kind" className="justify-between">
                  <SelectValue placeholder="Select a reference kind" />
                </SelectTrigger>
                <SelectContent>
                  {["style", "lyrics", "melody", "audio", "other"].map((kind) => (
                    <SelectItem key={kind} value={kind}>
                      {kind}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <input aria-label="Reference license" placeholder="License" data-testid="song-reference-license" className={`${fieldClass} w-28`} value={reference.license} onChange={(event) => setReference({ ...reference, license: event.target.value })} />
              <input aria-label="Reference source" placeholder="Source" data-testid="song-reference-source" className={`${fieldClass} w-28`} value={reference.source} onChange={(event) => setReference({ ...reference, source: event.target.value })} />
              <Button
                size="xs"
                variant="outline"
                disabled={studio.busy || !reference.title.trim() || !reference.license.trim() || !reference.source.trim()}
                data-testid="song-reference-add"
                onClick={() => void edit({ type: "addReference", title: reference.title.trim(), kind: reference.kind as "style", license: reference.license.trim(), source: reference.source.trim() })}
              >
                Add reference
              </Button>
            </div>
          </div>

          <details className="text-ui-xs" data-testid="song-score">
            <summary className="cursor-pointer text-foreground-subtle">Score (ABC): the melody YuE2 sings; edit the notes and lyrics above to change it</summary>
            <pre className="max-h-64 overflow-auto rounded border border-border p-1 font-mono text-ui-xs" data-testid="song-score-abc">{a ? arrangementToYueAbc(a) : ""}</pre>
          </details>

          <div className="flex flex-wrap items-center gap-1" data-testid="song-export-row">
            <span className="text-foreground-subtle">Route</span>
            <Select value={toSelectValue(routeId)} onValueChange={(value) => setRouteId(fromSelectValue(value) as typeof routeId)}>
              <SelectTrigger aria-label="Song route" data-testid="song-route" className="justify-between">
                <SelectValue placeholder="Select a song route" />
              </SelectTrigger>
              <SelectContent>
                {songRoutes.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id} disabled={!entry.available}>
                    {entry.available ? entry.label : `${entry.label} (unavailable)`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {routeId === "local-musicgen" || routeId === "local-yue2" ? (
              <>
                <input aria-label="Generation prompt" placeholder="Extra prompt" data-testid="song-prompt" className={`${fieldClass} w-48`} value={prompt} onChange={(event) => setPrompt(event.target.value)} />
                <input aria-label="Seed" data-testid="song-seed" type="number" className={`${fieldClass} w-20`} value={seed} onChange={(event) => setSeed(event.target.value)} />
              </>
            ) : null}
            <Button size="xs" variant="outline" disabled={studio.busy || !route?.available} data-testid="song-export" onClick={() => void exportSong()}>
              Export
            </Button>
          </div>
          {route ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="song-route-note">
              {route.limits} {route.license ? `Licence: ${route.license}.` : ""}
            </p>
          ) : null}
          {detail.lastExport ? (
            <p className="text-ui-xs" data-testid="song-last-export" data-ok={detail.lastExport.ok ? "yes" : "no"}>
              {detail.lastExport.ok
                ? `Exported ${detail.lastExport.exportId}.${detail.lastExport.unsupportedOutputs.length > 0 ? ` Not produced: ${detail.lastExport.unsupportedOutputs.map((entry) => `${entry.output} (${entry.reason})`).join("; ")}` : ""}`
                : `Refused (${detail.lastExport.code}): ${detail.lastExport.message}`}
            </p>
          ) : null}
          <ul className="space-y-0.5" data-testid="song-exports">
            {detail.exports.map((entry) => (
              <li key={entry.id} className="rounded border border-border p-1 text-ui-xs" data-testid="song-export-entry" data-export-id={entry.id} data-verified={entry.verified ? "yes" : "no"} data-route={entry.routeId}>
                <div>
                  <span className="font-medium">{entry.id}</span> {entry.verified ? "verified" : `not verified: ${entry.problems.join("; ")}`}
                  {entry.provenance ? ` · ${entry.provenance.source} · ${entry.provenance.route.modelId}${entry.provenance.route.revision ? `@${entry.provenance.route.revision.slice(0, 12)}` : ""}` : ""}
                  {entry.audio ? ` · ${entry.audio.seconds.toFixed(2)} s at ${entry.audio.sampleRate} Hz` : ""}
                  {entry.provenance ? ` · ${entry.provenance.performedVocals ? "sung vocals" : "no sung vocals"}` : ""}
                </div>
                <div className="text-foreground-subtle" data-testid="song-export-files">{entry.files.join(", ")}</div>
                {entry.provenance?.notation ? (
                  <div className="text-foreground-subtle" data-testid="song-export-notation">
                    MusicXML: {entry.provenance.notation.parts} parts, {entry.provenance.notation.measures} measures, {entry.provenance.notation.notes} notes, {entry.provenance.notation.quantizedNotes} quantized, {entry.provenance.notation.tiedNotes} tied
                  </div>
                ) : null}
                {entry.provenance?.generation ? (
                  <div className="text-foreground-subtle" data-testid="song-export-generation">
                    Prompt: “{entry.provenance.generation.prompt}”, seed {entry.provenance.generation.seed}, {entry.provenance.generation.license}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
