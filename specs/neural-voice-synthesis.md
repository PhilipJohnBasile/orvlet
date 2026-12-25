# Neural speech synthesis

> **Status:** implemented in the Orvlet Engine and the desktop (Settings → Voice, Read aloud and
> voice mode). Real-model acceptance needs the model the user downloads; see "Verification".

## Goal

The desktop can render agent feedback with a locally installed Qwen3-TTS model through Argmax's
open-source TTSKit. The generated audio stays on the Mac. The existing Apple system voice remains
available and remains selected until the user chooses neural speech.

## Ownership and call path

```text
Read Aloud / Voice Conversation / Settings → Voice
    │ IPlatformService; validated user settings and request parameters
    ▼
Main → OrvletEngineMediaService → authenticated loopback Engine API
    ▼
EngineSpeechHost actor → one active speech job → EngineNeuralSpeech → TTSKit / Core ML
```

- The Engine is the sole owner of its loaded TTSKit model and serializes synthesis with its existing
  speech-job admission (Apple and neural speech jobs share one line). It does not keep a second
  renderer queue or task/session state.
- Main resolves the Engine endpoint and bearer token. The token stays out of the renderer and
  service contracts.
- The UI requests model state, installation, voice listing and synthesis through
  `IPlatformService`; it never imports Engine or service runtime implementations.
- Speech controls cross the service and IPC boundaries as validated, bounded request fields.
  Cancellation of a request cancels generation and drops its audio result; a stale or cancelled job
  never starts playback after its caller has stopped.

## Package

- `argmax-oss-swift` **1.1.0** (commit `1e2a163736dfa5a198e637ae44c114e1c6d5cc2d`), pinned with
  `exact:` in `packages/desktop/native/orvlet-engine/Package.swift` and `Package.resolved`. Only the
  `TTSKit` product (and its `ArgmaxCore` target) is linked.
- Licence: MIT (Copyright 2024 argmax, inc.). `Sources/ArgmaxCore/External` is derived from
  huggingface/swift-transformers under Apache-2.0; the package's `NOTICES` file carries that notice.
  Both texts are recorded in `third-party/orvlet-engine/sources.json` and the generated
  third-party notices.

## Model licences and acceptance

- The TTSKit code above is MIT. The model weights are a separate matter, from two repositories:
  - `argmaxinc/ttskit-coreml` (the Core ML conversion Orvlet downloads) states **no licence** at the
    pinned commit: the Hugging Face API for that revision
    (`https://huggingface.co/api/models/argmaxinc/ttskit-coreml/revision/065712357592bc0d194cf7cd91852c5cde3eb1b8`,
    checked 2026-10-18) returns a `cardData` with no `license` field and no `license:` tag. Under
    `HubLicense` that is category `unknown`, which requires the user's acceptance; its acceptance key
    is `none` (the stated id, or `none` when none is stated).
  - The weights are a conversion of Qwen's Qwen3-TTS 1.7B custom-voice model. The upstream repository
    `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` states **Apache-2.0**
    (`https://huggingface.co/api/models/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` returns
    `cardData.license: "apache-2.0"` and a `license:apache-2.0` tag, checked 2026-10-18). The
    tokenizer repository `Qwen/Qwen3-0.6B` likewise carries a `license:apache-2.0` tag.
  - The upstream Apache-2.0 statement does not change what the conversion repository itself states,
    so Orvlet does not treat the conversion as permissive. Both facts are shown to the user.
- Settings → Voice shows this licence state next to **Download** before anything is fetched: the
  conversion repository states no licence, and the upstream Qwen weights are Apache-2.0. The user's
  explicit Download action carries the acceptance: the desktop sends `acceptLicense` with the
  acceptance key of the licence the engine's status surfaces (`none` while the pinned conversion
  states none), and only from that Download action — never from status checks, retries it starts
  itself, or speech requests. This mirrors model downloads (`ModelDownloads.swift`): the engine
  re-checks the live listing at the pinned commit and refuses with `license_not_accepted`
  ("Accept the license (…) before downloading …") when the listed licence requires acceptance and the
  request did not carry its exact acceptance key. An unknown or restrictive licence therefore still
  refuses without acceptance, and a wrong key refuses. A listing that states no licence at all is
  treated as `unknown` (acceptance key `none`), never as permissive.

## Model and network boundary

- TTSKit and its model are optional. No model is bundled, selected, loaded, fetched, or updated at
  startup. A speech request never causes a model download.
- The supported model is the **Qwen3-TTS 1.7B custom-voice** variant from the public
  `argmaxinc/ttskit-coreml` repository (component folders `qwen3_tts/<component>/12hz-1.7b-customvoice/<variant>/`
  with TTSKit 1.1.0's default variants), plus the tokenizer files (`tokenizer.json`,
  `tokenizer_config.json`, and `config.json` when present) from `Qwen/Qwen3-0.6B`, which TTSKit uses
  as the Qwen3-TTS tokenizer. Argmax documents the model as macOS-only and approximately 2.2 GB. It is
  required for style instructions, so it is the only neural model. Until it is installed and
  validated, neural speech is reported as unavailable; nothing falls back to Apple Speech or
  another model.
- Settings → Voice → Neural voice shows **Download** with the model name, the expected size and the
  licence state above. Only that user action starts a download, and it carries the licence
  acceptance described in "Model licences and acceptance". The Engine downloads with its own Hugging Face client
  (`HubClient`), not TTSKit's downloader, so the transfer uses Orvlet's proxy and certificate
  settings and has no hidden retries: it lists both repositories at **pinned commits**
  (`/api/models/<id>/revision/<sha>?blobs=true`, refusing an answer for any other commit):
  `argmaxinc/ttskit-coreml` at `065712357592bc0d194cf7cd91852c5cde3eb1b8` (the 1.7B components are
  30 files, 2,168,126,409 bytes there) and `Qwen/Qwen3-0.6B` at
  `c1899de289a04d12100db370d81485cdf75e47ca`. A new model revision needs a code change and review.
  It downloads each selected file once, checks every file's SHA-256 (LFS)
  or Git blob id, and fails with the first error. Retrying is a new user action. No Hugging Face token
  is asked for or sent. Progress (bytes, files) and cancellation are shown; a failure is shown with
  its message.
- Files live only in Orvlet's own area: `<engine state directory>/neural-speech/qwen3-tts-1.7b/`
  (`{dataRoot}/engine/neural-speech/…`). A download writes into `staging/` there; on success the
  Engine writes `manifest.json` (repositories, commits, files, sizes, checksums) and renames
  `staging/` to `installed/`. Cancellation or failure deletes only `staging/`, and so does the next engine start for a download
  an earlier engine left unfinished (downloads are not resumed). **Remove** deletes only
  `installed/`. Other applications' caches are never read, moved or changed. Installed files survive
  restarts.
- An installed model is validated without network: the manifest must parse, every listed file must
  exist with its recorded size, and every Core ML component folder and `tokenizer.json` must be
  present. Synthesis then loads TTSKit with `modelFolder` and `tokenizerFolder` set and
  `download: false`, so generation never contacts the network. A missing or incomplete model returns
  an explicit unavailable-model error.
- Install, cancel and remove are owner-only routes: a request forwarded by the API-key or LAN gateway
  is refused (403), and neither gateway lists these routes.

## Engine API

- `GET /v1/audio/neural-speech` → the state:
  `{ model, name, expected_bytes, state, received_bytes?, total_bytes?, files_done?, files_total?, error?, license?, license_details?, upstream_repository, upstream_license, installed?: { revision, tokenizer_revision, bytes, installed_at }, voices, emotions }`
  where `state` is `not_installed`, `downloading`, `installed`, `failed` or `unavailable` (no state
  directory). `voices` is the fixed Qwen3-TTS speaker list (`id`, `name`, `language` = the speaker's
  native language, `description`). `license` is the conversion repository's stated licence id when it
  states one; `license_details` is its full `HubLicense` (`id`, `name`, `link`, `category`,
  `requiresAcceptance`, `summary`) — the pinned licence until a live listing replaces it — and
  `upstream_repository` / `upstream_license` name the upstream Qwen weights and their stated licence.
- `POST /v1/audio/neural-speech/install` starts the download (202 with the state; 409 while one is
  running or the model is installed). Its optional JSON body is `{ "acceptLicense": "<key>" }`, the
  user's licence acceptance (see "Model licences and acceptance"); an empty body accepts nothing, and
  a download whose listed licence requires acceptance then fails with `license_not_accepted` before
  any file is fetched. A body that is not a JSON object with a string `acceptLicense` is refused
  (400).
- `POST /v1/audio/neural-speech/cancel` cancels a running download.
- `DELETE /v1/audio/neural-speech` removes the installed model (409 while downloading).
- `GET /v1/models` lists `qwen3-tts-1.7b` with capability `speech` only while it is installed.
- `GET /v1/audio/voices` keeps listing Apple voices only (backward compatible).

## Speech request

`POST /v1/audio/speech` keeps the existing Apple model contract. Neural requests use the model id
`qwen3-tts-1.7b` and a voice id from the neural voice list (`ryan`, `aiden`, `ono-anna`, `sohee`,
`eric`, `dylan`, `serena`, `vivian`, `uncle-fu`). The request accepts:

- `speed`: `0.25`–`2.0`, relative to normal playback speed; default `1`.
- `pitch`: `-12`–`12` semitones; default `0`.
- `emotion`: `neutral`, `calm`, `friendly`, `excited`, or `serious`; default `neutral`.
- `language`: one of TTSKit's Qwen3 languages (`english`, `chinese`, `japanese`, `korean`, `german`,
  `french`, `russian`, `portuguese`, `spanish`, `italian`); default `english`.
- `response_format`: the existing bounded WAV or PCM response (24 kHz mono 16-bit).
- `instructions` is refused for the neural model; style comes only from `emotion`.

These values are validated at the HTTP boundary. Speed and pitch are applied to the generated audio
offline with `AVAudioUnitTimePitch` (pitch-preserving rate; pitch in cents = semitones × 100); with
speed `1` and pitch `0` the model output is only converted to 24 kHz 16-bit. The emotion enum maps
to a small deterministic set of explicit natural-language TTSKit style instructions
(`NeuralSpeechControls.Emotion.instruction`); it does not infer emotion from the text,
conversation, user or task.

The existing Apple speech model continues to accept its current speed control and also accepts
`pitch` (`-12`–`12` semitones, default `0`). Pitch is applied to the system voice as
`AVSpeechUtterance.pitchMultiplier = 2^(pitch / 12)`, which is exactly Apple's documented
0.5–2.0 range; the engine does not resample or post-process the audio. `emotion` other than
`neutral` and `instructions` are refused with an explicit unsupported-control error, never ignored.
The Apple model does not claim to be neural. Its voice IDs, model ID and response format remain
backward compatible; a request without `pitch` renders exactly as before. Measured on Apple's compact
Samantha voice, `+12` roughly doubles the fundamental (about an octave) while `-12` lowers it only
about 13% (about 2.4 semitones). Settings therefore label the steps as requested settings
("Pitch setting −3"), never as achieved semitones, and say that lowering is slight on Apple voices.

## Settings and migration

- Keep `readAloudEngineVoice` as the existing Apple voice preference. Do not reinterpret or migrate
  its stored value to a neural voice.
- `readAloudEnginePitch` (integer semitones, `-12`–`12`, absent means `0`) is the pitch Read aloud
  and voice mode send with an Orvlet Engine voice, Apple or neural. Settings → Voice shows it next to
  the engine voice. An invalid stored value is dropped, not clamped into a different pitch.
- `readAloudVoiceSource`: `system` (absent means `system`) or `neural`. `neural` makes Read aloud and
  voice mode speak with the neural model; `system` keeps today's path (the Orvlet Engine Apple voice
  when one is chosen, else the window's system voice).
- `readAloudNeuralVoice` (one of the speaker ids; absent means `ryan`) and `readAloudNeuralEmotion`
  (one of the emotions; absent means `neutral`). Invalid stored values are dropped.
- The default remains the current local Apple voice path, so upgrading never downloads a model or
  changes spoken output. Choosing **Neural voice** before the model is installed is allowed; speaking
  then fails with the unavailable-model error rather than switching voices.
- Controls use existing Settings → Voice components and the `text-ui-*` typography scale. All new
  interface and error text is English.

## Failure behavior

- Missing model, partial install, Core ML load failure, invalid voice, unsupported control, corrupt
  output, timeout, and cancellation each fail closed with a bounded, user-readable error.
- The Engine checks cancellation between load and generation phases and after generation, deletes
  only its incomplete staging files, and keeps no audio after a terminal result.
- A neural failure never changes the saved voice choice and never silently switches to Apple or a
  hosted service.

## Verification

Source tests cover request bounds, control mapping, model selection from a repository listing,
install state transitions (download, checksum failure, cancellation, removal) against a fake file
source, offline validation of the installed layout, audio geometry of the speed/pitch processing,
the HTTP routes with a fake generator, the media service and IPC contracts, and that both Read
Aloud and Voice Conversation pass the selected source, voice and controls through the public
platform contract.

Real acceptance requires the downloaded 1.7B model, generation while offline, and objective audio
checks for the selected voice, pitch, speed and each supported emotion through the actual Engine
callers ("Objective audio checks" below). Type checking or a fake generator alone does not establish model acceptance. The real-model
check is `ORVLET_NEURAL_TTS_MODEL_DIR=<installed folder> swift test --filter NeuralSpeechRealModelTests`
in `packages/desktop/native/orvlet-engine`, which loads the installed folder through the same
`TTSKitNeuralSpeechGenerator` and writes WAV files for each emotion and a pitch/speed pair.

### Objective audio checks

The row criterion replaces a human listening gate with objective checks on the real model. A
listening pass stays optional for the owner. The checks are:

- `tests/fixtures/neural-speech-real.row1189.mts`. It starts the engine binary on an isolated home
  and installs through the media service's `installNeuralSpeech` with the licence acceptance key the
  status asks for (the call the Download action makes). It then renders through `synthesize`:
  - Every emotion must give a non-silent render (peak > 1,000, RMS > −40 dBFS, 1–30 s).
  - Every render goes through an ASR round trip in the engine's own Whisper route (faster-whisper
    checkpoint); the word error rate must be ≤ 0.25 against a sentence of common words.
  - Speed 1.5 must shorten the median duration of three renders to < 0.85×.
  - Pitch +4 / −4 semitones must move the median f0 of three renders to > 1.1× / < 0.9×. Each
    render is a fresh sampled generation, so single renders vary; that is why the medians are used.
  It writes the WAVs and a `receipt.json`. The metrics come from `tests/support/audioChecks.ts`,
  which is itself checked on synthetic tones by `tests/audio-checks.row1189.test.ts`.
- `tests/fixtures/neural-speech-download-ui.row1189.mjs`, the source-built app. It presses Settings
  → Voice → Neural voice → Download, waits for `installed`, uses Read aloud with the neural voice
  (the WAV is captured in the page and checked for 24 kHz, non-silent, plausible length), then
  Remove.
- `NeuralSpeechRealModelTests` on the installed folder.

## Apple Personal Voice (opt-in)

System voices cataloged by `NativeSpeechVoice` exclude `.isPersonalVoice` voices by default (`allowPersonalVoice = false`) so Orvlet never accesses Personal Voices or triggers macOS authorization unexpectedly.

- **Setting**: `readAloudAllowPersonalVoice` (boolean, default `false`), exposed in **Settings → Voice → Read aloud** as **Include Apple Personal Voice**.
- **Explicit authorization**: Enabling the toggle calls `AVSpeechSynthesizer.requestPersonalVoiceAuthorization` explicitly through the desktop Host/Engine route (`POST /v1/audio/personal-voice/authorize`, loopback/local caller only). Disabling or leaving the toggle off never requests authorization and omits Personal Voices from `/v1/audio/voices` and `/v1/audio/speech` playback (`NativeSpeechSynthesis.render`).
- **Live propagation**: `allowPersonalVoice` flows through `EngineOptions` (`hello` and `configure`) into `EngineSpeechHost` and `NativeSpeechSynthesis`, updating the voice list immediately without restarting the engine.

## SDK reference

Argmax's public documentation describes the open-source TTSKit package and Qwen3-TTS API, including
the 1.7B-only style instruction support: [Argmax Open-Source SDK README](https://github.com/argmaxinc/argmax-oss-swift).
