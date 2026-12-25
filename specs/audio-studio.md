# Audio studio (rows 1566, 1568, 1569)

Status: Host service, artifact-service request and design-canvas interface implemented; real Electron
acceptance in `tests/fixtures/editor-design-rows-real-app.mjs` scenarios 1566, 1568 and 1569 (receipts
`docs/parity-workstreams/receipts/ledger-close-20261017/row1566-closer-studio.md` and siblings).

## Ownership

- Protocol and pure rules: `@orvlet/shared/audio-studio` (`audioStudioRequestSchema`, song edits
  `applySongEdit`, `songPrompt`, `wordErrorRate`). MusicXML: `@orvlet/shared/music-arrangement`
  (`exportMusicXml`).
- Host: `packages/services/src/audio-studio/` (`withAudioStudio`), registered on the artifact
  service of the Host that owns the workspace. One method, `audioStudio({taskId, workspacePath,
  workspaceIdentity?, request})`; the Host validates the request and checks the task belongs to the
  workspace before touching anything. Songs, audio projects and dubs are each changed by one request
  at a time (per-item serial queue); long jobs carry a job id and `{kind:"cancel", jobId}` stops that
  job's process group.
- Interface: `packages/ui/src/design-canvas/AudioStudioBar.tsx` (the "Audio" row of the design
  canvas, beside Movie), through `useAudioStudio` and the artifact service only.

## Routes

`<data>/audio-routes/v1/routes.json` (`version: 1`, `python`, `models.{musicgen, melRoformer,
htdemucs, samAudio, deepFilterNet, whisper}`, absolute paths), editable in the interface. A route is
available only when its files exist; Orvlet never downloads weights, installs packages, falls back
to another route or contacts a network service. Helpers run with `HF_HUB_OFFLINE=1`. A model folder that names its text encoder by Hugging Face id (SAM-Audio's
`text_encoder.name`, `t5-base`) makes the route available only when that encoder has a snapshot in
the hub cache (`HF_HUB_CACHE`, `HF_HOME`/hub or `~/.cache/huggingface/hub`, which the helpers receive
when set); otherwise the route says so instead of failing at run time.

| Route | Area | Model and licence |
| --- | --- | --- |
| `notation-synth` | song | built in |
| `local-musicgen` | song | `facebook/musicgen-small` (weights CC-BY-NC-4.0, non-commercial), transformers + torch, 32 kHz mono, at most 30 s, no stems, no vocals |
| `mlx-mel-roformer` | separation | Kim Vocal 2 (MIT) |
| `torch-htdemucs` | separation | Meta HTDemucs v4 `955717e8` (MIT), stems drums, bass, other, vocals |
| `mlx-sam-audio` | separation (text-guided) | `mlx-community/sam-audio-base` (SAM License) + `t5-base` |
| `mlx-deepfilternet` | restoration | DeepFilterNet v3 (MIT) |
| `engine-whisper-asr` | dubbing | original Whisper Safetensors folder through the Orvlet Engine |

## Songs (row 1566)

`<workspace>/audio-studio/songs/<id>/song.json` holds the arrangement with a revision; edits name
the expected revision. The window sends its own edits one after another, each naming the revision
the previous edit returned (`packages/ui/src/design-canvas/revisionEditQueue.ts`), so quick
successive edits never refuse each other; a change made elsewhere is still refused as stale. Exports are written to a hidden staging folder and renamed into
`exports/<exportId>/` (document, MIDI, `song.musicxml`, WAV, stems for the synthesizer,
`provenance.json`). A MusicGen export records route kind `local-model`, model id, the folder's
Hugging Face revision, prompt, seed, weights and helper SHA-256 and the licence; admission
(duration, lyrics) runs before the model. Reading a song re-opens every export with `openBundle`
and shows it as not verified when any file no longer matches its hash. The song list counts export bundles (not their `<id>.meta.json` files).

MusicXML 4.0 partwise: divisions 8 per quarter (32nd grid), one part per track, voices split for
overlapping lines (at most four), notes crossing barlines tied, key signature from the key, drums on
a percussion staff, sections as rehearsal marks, lyric lines as text directions. Quantized, tied and
shortened notes are counted in `provenance.notation`; MIDI stays the exact record.

## Audio projects (row 1568)

`<workspace>/audio-studio/edits/<id>/` is an `orvlet audio` project; every action runs that command
(the agent CLI this Host starts, `resolveOrvletCliProgram`) and reads its JSON, so the project
rules have one implementation (`specs/audio-editing-and-separation.md`).

## Dubbing (row 1569)

`<workspace>/audio-studio/dubs/<id>/` holds `dub.json` (project, revision), the source copied as
16-bit `source.wav`, an optional `background.wav` and a persisted render cache. Diarize uses the
engine's speaker diarization with transcription (Whisper folder when set) and replaces speakers and
segments; Separate background runs the Mel-Band RoFormer route through an audio project inside the
dub and keeps its exact instrumental residual as the stem; Render uses the dubbing service with
engine voices, exports to `export/`, and, when asked, transcribes the final mix in each segment's
span with Whisper and records the word error rate (pass at 0.35) in `intelligibility.json`.

## Captions (row 1492)

`<workspace>/audio-studio/captions/<id>/` holds a timed source and translated caption export
(`captions.json`, SRT and WebVTT per track, `captions-source.json`). The tab, its requests, the
video-container intake and the display are specified in `specs/timed-translated-captions.md`
("Media intake", "In the app"). Transcription uses the `whisper` folder of these routes through
the Orvlet Engine; translation uses a model the user picks from the workspace's configured models.

## Singing Vocals (YuE2), Sound Effects (MOSS-SoundEffect), and Music Export Controls (rows 2644, 2924)

The Audio Studio service layer (`packages/services/src/audio-studio/`) extends local offline route execution and song export controls:

- **Isolated Offline Audio Worker** (`orvlet_audio_worker.py`, spawned with `python -I` and `install_offline_guard()`
  blocking non-loopback `socket.connect` and `socket.getaddrinfo`, stripping proxies/`NODE_OPTIONS`, and setting `HF_HUB_OFFLINE=1`,
  `TRANSFORMERS_OFFLINE=1`, `DIFFUSERS_OFFLINE=1`, `HF_HUB_DISABLE_TELEMETRY=1`):
  - `yue2` subcommand (`local-yue2` route, `yue2Helper.ts`): sings the song. It runs `yue-synth` from yue2.cpp (MIT, GGML Metal;
    the user builds it and names the binary as `yue2Synth` in the routes file) on the YuE2-3B GGUF set in `models.yue2`
    (`YuE2-3B-Q8_0.gguf` and `YuE2-Vae-F32.gguf` from `Serveurperso/YuE2-GGUF`; model licence CC-BY-NC-4.0, non-commercial, shown
    on the route and recorded in the export). The request carries the style tags, the lyrics with their section tags (`[Verse]`,
    `[Chorus]`, from the arrangement's sections), `cot: "melody"` and the song's **score**: the arrangement rendered as a YuE2
    melody ABC (`arrangementToYueAbc`, `@orvlet/shared/music-arrangement`; `L:1/32`, the tempo, metre and key, a `V: Vocal` voice
    from the `vocal-notation` track or else the first `melody` track, a silent `V: Ins` voice, one `%` block per section). YuE2
    therefore sings the melody the user wrote; editing a note and exporting again re-renders the song from the edited score. The
    WAV is 48 kHz stereo; `vocals: true` is recorded only after `yue-synth` succeeds. Missing weights, binary or lyrics fail with a
    plain reason and nothing is written.
  - The Songs panel shows the score as ABC text (read-only; the notes and lyrics editors change it) and offers the
    `YuE2 singing` export next to the notation synthesizer and MusicGen.
  - `moss-soundeffect` subcommand (`mlx-moss-soundeffect` route, `mossSoundEffectHelper.ts`): Generates ambient sound effects from a
    local `OpenMOSS-Team/MOSS-SoundEffect` checkpoint paired with `OpenMOSS-Team/MOSS-Audio-Tokenizer` via `mlx_audio` offline.
- **Music Export Controls & Tempo/BPM Metadata** (`audioExport.ts`, `songs.ts`):
  - Song exports accept optional `bpm` (`20..300`) override and target format (`"wav"` default or `"mp3"` with configurable `bitrateKbps`).
  - BPM metadata is propagated into arrangement/provenance metadata, WAV `LIST/INFO` (`IBPM`), and ID3v2 (`TBPM`) tags when transcoding
    to MP3 via user-installed `ffmpeg` (argv-only, no shell). If `ffmpeg` or an MP3 encoder (`libmp3lame` / `mp3`) is unavailable, MP3
    export fails loudly with a clear configuration error instead of falling back silently.
