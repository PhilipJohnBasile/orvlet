# Local file search: documents, images and video frames by name, text or meaning

Ledger row 1638. An opt-in search over folders the user chooses on this Mac, from one box, by
filename, by exact text, or by meaning. Everything runs on this Mac: text is read locally, images
and sampled video frames are embedded with the Model library's local image-text (CLIP) model on the
Orvlet Engine (`specs/mlx-multimodal-embeddings-v153-row-1044.md`), and nothing is uploaded.

## Turning it on

Command palette **Search files on this Mac…** opens the **Local file search** dialog. It is off
until the user turns on **Index these folders** and adds at least one folder (Choose folder… or a
typed absolute path). Settings are the Local Host's `<data root>/local-search/settings.json`
(`{ enabled, folders }`, 0600). Turning indexing off stops a running pass at the next file and
keeps the index; turning it on again continues from the stored index (unchanged files are not
read again). **Delete index** is separate and explicit.

## Indexing

The window's Local Host owns one pass at a time (`createLocalFileSearchService`). It walks each
folder (no hidden entries, no symlinks out of the folder, depth ≤ 12, at most 20,000 files) and,
for each supported file whose size or modification time changed:

| Kind | Extensions | Indexed |
|---|---|---|
| document | txt md markdown csv json yaml yml html htm log rtf (text), pdf (PDF text helper), docx pptx xlsx (Office extraction) | name, first 64 KiB of text |
| image | jpg jpeg png gif webp heic tiff bmp | name; a CLIP image vector when the meaning model is available |
| video | mp4 mov m4v | name; up to 12 frames sampled evenly by the PDF text helper's `--video-frames` mode (AVAssetReader + VideoToolbox hardware decode to `IOSurface`-backed `CVPixelBuffer`s, scaled with CoreImage to longest side 448 px, falling back to `AVAssetImageGenerator` on unsupported codecs), each with its time and CLIP vector |

HEIC, TIFF and BMP images and video frames are converted to JPEG by the helper or by `sips` before
embedding (the engine accepts PNG, JPEG, GIF and WebP). Files over 200 MB are indexed by name only.
The index is `<data root>/local-search/index.json` (0600): one entry per file with path, kind, size,
mtime, text, vectors and the meaning model id they were made with. Vectors made by another model identity are
discarded and re-made; without a meaning model the entries keep name and text only and say so.

## Meaning model

The meaning model is the Model library's selected embedding model when it is a CLIP image-text
model (`orvletEmbeddingModel`). The Host calls the Orvlet Engine's
`POST /v1/multimodal/embeddings` on loopback with the engine's own token. A query's text is embedded
with the same model. When no CLIP model is selected (or the engine is unavailable) indexing and
search still work by name and text, and the dialog says meaning search is unavailable and why.

  `orvlet-cosine-topk` / native helpers. When the desktop Host supplies a `NaturalLanguage` text fallback (`specs/natural-language-fallback.md`), document text and spoken transcript segments can still be searched by semantic meaning with zero VRAM when no MLX/CLIP/GGUF embedding model is loaded, while image/video-frame meaning search continues to report that no CLIP model is selected.

## Search

`searchLocalFiles({ query, limit })` returns at most 50 results, each with how it matched:

- **name**: every query word appears in the file name (case-insensitive);
- **text**: the query appears in the document text (case-insensitive), with a one-line snippet;
- **meaning**: cosine similarity of the query's CLIP text vector with the image vector, or with the
  best frame of a video (the result names that frame's time). Meaning results below 0.2 are
  dropped.

Name and text matches rank first, then meaning by score. Results show the kind, folder, match and,
for a video, the frame time; each has **Open** (the default app), **Reveal in Finder** and
**Quick Look** (Electron's `BrowserWindow.previewFile`). Main acts only on an absolute path to an existing regular
file (not a symlink); it opens nothing else.

## Audio and video moments (row 1979)

Product rule: a text query finds the **moment** in a video or podcast, not only the file. Video
(`mp4 mov m4v`) and audio (`mp3 m4a wav aac flac ogg opus`) files are indexed with timed transcript
segments; each result lists up to 5 moments, each with a time, its source (`transcript` or
`frame`) and how it matched.

- **One space.** The meaning model is the CLIP image-text model. Frame vectors, spoken-segment text
  and the query text are all embedded by that one model, so a query is compared with both without a
  second model. Image-text and text-text cosines are not on one scale, so frames and segments are
  ranked separately (frame floor 0.2, segment floor 0.6) and fused by reciprocal-rank fusion
  (k = 60). Segment text is cut to 300 characters (CLIP reads about 77 tokens).
- **Exact strings first.** A case-insensitive substring of a segment's words is an exact `text`
  moment and always ranks above fused meaning moments (earliest first). Exact transcript matches work
  with no meaning model. The result's `snippet` is the spoken line and `frameTimeSeconds` the first
  moment's time.
- **Transcripts** come from the injected `transcribe(path, signal)` port (timed segments; empty when
  there is no speech). Without it, media are indexed by name and frames only and the dialog does not
  claim otherwise. The port may use any local speech model; nothing is uploaded.
- **The desktop Host's port (row 1979).** `createLocalSearchEngineTranscriber` converts the file to
  16 kHz mono WAV with the user's ffmpeg or macOS afconvert (caption intake), transcribes it with
  local Whisper through the Orvlet Engine using the Whisper folder from Audio studio, Local routes,
  and forced-aligns the transcript so each span is a measured time. No network and no model
  download. With no engine or no Whisper folder the port throws `LocalSearchTranscribeUnavailableError`:
  the pass logs it, stores no error and no empty transcript, and the file stays name-and-frames
  only until a route exists (then it is transcribed). Speech longer than the engine's 25 MiB audio
  limit (about 13 minutes of 16 kHz mono) is that file's stored error; it stays name-and-frames only.
- **State ownership.** The Local Host's `index.json` owns `segments` (`s`, `e`, `text`, optional `v`)
  and `segmentIdentity` beside `frames`. No other store holds transcripts.
- **Bounded and incremental.** Size or mtime unchanged: no transcription, no embedding. A changed
  file is transcribed again; a changed meaning model re-embeds segment text only (the transcript is
  kept). At most 2,000 segments per file, files over 200 MB by name only, 12 frames per video, a pass
  stops at the next file when indexing is turned off, and a transcription failure is stored as that
  file's error without stopping the pass.

Acceptance: with a podcast saying "the lighthouse renovation schedule" 4.3 s in, searching
"lighthouse renovation" returns it with a transcript moment at 4.3 s; in a video whose second scene
(drawn word VOLCANO) starts at 3.1 s, "a volcano" returns a frame moment after 3.1 s and "red
tractor" returns the spoken moment at 3.1 s; "budget meeting" (no shared words) returns the
podcast's first spoken segment by meaning; a second pass over unchanged files transcribes and
embeds nothing.

Verification: `tests/local-media-moments.row1979.test.ts` (fake vectors and transcripts: exact
first, rank fusion, no-model exact search, incremental and bounded behaviour) and the opt-in
`tests/local-media-moments-real.row1979.test.ts` (real CLIP ViT-B/32 + Whisper tiny from
`~/.orvlet/models`, ffmpeg-cut frames and speech spans, `say`-made speech). Wiring the port to the
Orvlet Engine's transcription route in the desktop Host is covered by `packages/services/test/localSearchEngineTranscriber.row1979.test.ts` and `tests/fixtures/local-search-speech-real-app.row1979.mjs`.

## Verification

- `tests/local-file-search.row1638.test.ts`: walking, kinds, change detection, name/text/meaning
  ranking with fake vectors, model identity change, stop on disable keeping the index, no meaning
  model, refusal of paths outside the folders.
- `tests/local-file-search-real.row1638.test.ts` (opt-in, `ORVLET_ROW1638_REAL=1`): the real Orvlet
  Engine with the local `openai/clip-vit-base-patch32` folder and the real frame helper on a folder
  of licensed photos, a two-scene video and documents: a meaning query returns the matching image
  and the right video frame; with the meaning model removed filename and exact-text queries still
  work; turning indexing off stops it and keeps the index.
- `tests/local-file-search.row1638.electron.mjs`: the dialog in the real desktop app (opt-in on,
  folder added, name and text search, the meaning-unavailable notice, Open / Reveal in Finder /
  Quick Look reaching Main with the path; the native calls are recorded, not shown).

## Local artifact and attachment actions

On macOS, an available local artifact or attachment offers Quick Look and Share. Space on
the focused artifact preview or Quick Look menu item opens the preview. Main validates absolute paths
to regular files, rejects symlinks at the supplied path, and requires a live owning window.
Quick Look uses that window's preview API. Share opens the native share sheet via Electron
ShareMenu, where the user chooses a service such as AirDrop, Notes or Messages. These actions
do not fetch remote files or materialize encrypted or historical artifacts for sharing.
