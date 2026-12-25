# Local speech routes, consented voice profiles and designed voices

Ledger rows 579 (Kokoro text to speech), 414 (SenseVoice speech to text), 1271 (consented
reference-voice synthesis) and 1636 (voices designed from a text description). `orvlet speech` runs these models on this Mac through the user's own
Python with `mlx-audio`, from model folders the user has placed locally. Orvlet does not bundle,
download or update any of these models or packages.

## Routes

| Route id | Task | Model folder (example) | Licence |
| --- | --- | --- | --- |
| `kokoro` | text to speech with a named Kokoro voice | `mlx-community/Kokoro-82M-bf16`: `kokoro-v1_0.safetensors`, `config.json`, `voices/<name>.safetensors` | Apache-2.0 |
| `qwen3-tts-clone` | text to speech in a consented profile's voice | `mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16` (or 1.7B-Base): `model.safetensors`, `config.json` with `model_type: qwen3_tts`, `tts_model_type: base`, `speech_tokenizer/model.safetensors` | Apache-2.0 |
| `qwen3-tts-design` | a new voice from a text description (preview samples) | `mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-bf16`: `model.safetensors`, `config.json` with `model_type: qwen3_tts`, `tts_model_type: voice_design`, `speech_tokenizer/model.safetensors` | Apache-2.0 |
| `sensevoice` | speech to text (auto, en, zh, ja, ko, yue) | `mlx-community/SenseVoiceSmall`: `model.safetensors`, `config.json`, `am.mvn`, `chn_jpn_yue_eng_ko_spectok.bpe.model` | FunASR Model License |
| `indextts` | text to speech in a consented profile's or designed voice (row 2991) | `mlx-community/IndexTTS`: `config.json` (`model_type: indextts`), `model.safetensors`, `tokenizer.model` | Apache-2.0 |
| `indextts2` | text to speech in a consented profile's or designed voice (row 2991) | `mlx-community/index-tts2-mlx`: `config.yaml` (`version: 2.0`, `s2mel`), `gpt.safetensors`, `s2mel.safetensors`, `bpe.model`, `bigvgan/model.safetensors` | bilibili Model Use License Agreement (restrictive; read `LICENSE.txt` before use) |
| `voxcpm2` | text to speech with the model's default voice (row 2991) | `mlx-community/VoxCPM2-4bit`: `config.json` (`model_type: voxcpm2`), `model.safetensors`, `tokenizer.json` | Apache-2.0 |
| `zonos2` | text to speech with the model's default voice (row 2991) | `mlx-community/Zyphra-ZONOS2`: `config.json` (`model_type: zonos2`), sharded `.safetensors`, plus local `mlx-community/descript-audio-codec-44khz` (`dac/`, sibling folder, or local HF cache) | Apache-2.0 (see upstream `Zyphra/ZONOS2` card) |
| `fish-s2-pro` | text to speech with the model's default voice and inline prosody tags (row 2991) | `mlx-community/fish-audio-s2-pro-8bit`: `config.json` (`model_type: fish_qwen3_omni`), `model.safetensors`, `codec.safetensors`, `tokenizer.json` | Fish Audio Research License (research/non-commercial only; commercial use requires a separate Fish Audio license) |
| `omnivoice` | text to speech supporting zero-shot speech, consented reference voice cloning, and instruction-driven voice design (rows 2670, 3275) | `k2-fsa/OmniVoice` (`k2-fsa--OmniVoice`): `config.json`, model weights, tokenizer | Apache-2.0 |
| `maya2-native` (`maya2` in desktop speech schema) | text to speech with one of the checkpoint's 20 named Maya 2 speakers (`voices/voices.json`: `Ahana`, `Vaidehi`, `Malini`, `Charvi`, `Jahnavi`, `Anirban`, `Nakul`, `Vasant`, `Siddhant`, `Satvik`, `Abhay`, `Nivedita`, `Ishwari`, `Ritvik`, `Vrinda`, `Sreekar`, `Kayal`, `Shaunak`, `Akshat`, `Tanushree`); `--language` (`as`, `bn`, `en`, `gu`, `hi`, `kn`, `ml`, `mr`, `or`, `pa`, `ta`, `te`, default `hi`) is passed through unchanged; rows 2415, 2717 | `maya-research/maya2-native` (`model-0000N-of-00002.safetensors`, `maya3_config.json`, `backbone/`, `voices/`), run by Orvlet's MLX port, or mlx-audio's conversion such as `aruntemme/maya2-native-mlx-8bit` (`model.safetensors`, `config.json` with `model_type` `maya2`, `backbone/`, `voices/`), run by mlx-audio's own Maya 2 model; the Mimi codec comes from the folder's `codec/` or the local Hugging Face cache, never the network | Apache-2.0 |

- **Capability labeling in Settings → Voice (row 2670)**: Settings → Voice lists Qwen3-TTS (`Base` for **Voice cloning**, `VoiceDesign` for **Instruction voice design**), VoxCPM2 (**Zero-shot TTS**, **Voice cloning**), Fish Audio S2 Pro (**Zero-shot TTS**, **Voice cloning**, **Inline prosody tags**), IndexTTS / IndexTTS2 (**Voice cloning**), Zonos 2 (**Zero-shot TTS**), and OmniVoice (**Zero-shot TTS**, **Voice cloning**, **Instruction voice design**) with explicit capability badges and pre-download license disclosures.
| `granite-speech5` | speech to text (`en`, multilingual ISO-639 codes, `auto`; row 2415) | `ibm-granite/granite-speech-5.0-470m-turboctc`: `config.json` (`model_type: granite_speech`), `model.safetensors`, `tokenizer.json` | Apache-2.0 |
| `phonon2` | speech to text (`en`, `fr`, `de`, `es`, `it`, `pt`, `auto`; row 2415) | `mlx-community/Phonon-2`: `config.json` (`model_type: phonon`), `model.safetensors`, `tokenizer.json` | CC-BY-4.0 |
| `ming3-asr` | speech to text (`en`, `zh`, `ja`, `ko`, `yue`, `auto`; row 2415) | `mlx-community/Ming-3.0-asr-tiny-4bit`: `config.json` (`model_type: ming3_asr`), `model.safetensors`, `tokenizer.json` | Apache-2.0 |
| `whisper` | speech to text (row 2923) | `mlx-community/whisper-large-v3-turbo`: `config.json` (`model_type: whisper`), `weights.safetensors` | MIT |
| `canary` | speech to text (row 2923) | `CogniSoftOrg/canary-1b-v2-mlx-bf16` (MLX conversion of `nvidia/canary-1b-v2`): `config.json`, `model.safetensors`, `tokenizer.model` | CC-BY-4.0 |
| `qwen3-asr` | speech to text (row 2923; the Engine's native GGUF Qwen3-ASR adapter is separate) | `mlx-community/Qwen3-ASR-0.6B-8bit`: `config.json` (`model_type: qwen3_asr`), `model.safetensors` | Apache-2.0 |
| `moonshine` | speech to text, English (row 2923) | `UsefulSensors/moonshine-base`: `config.json` (`model_type: moonshine`), `model.safetensors`, `tokenizer.json` | MIT |
| `nemotron-asr` | speech to text (row 2923) | `mlx-community/nemotron-3.5-asr-streaming-0.6b-8bit`: `config.json`, `model.safetensors`, `tokenizer.model` | NVIDIA Open Model License |

- **Speech suite (row 2923)**: `whisper`, `canary`, `qwen3-asr`, `moonshine`, `nemotron-asr` run on the generic `mlxstt` helper task and `omnivoice` on `mlxtts` (zero-shot, the model's default voice). The CLI route list now carries every family the speech-suite row names (Whisper, Canary, SenseVoice, Qwen3-ASR, Moonshine, Nemotron-3.5-ASR, OmniVoice, Fish S2 Pro, VoxCPM2, IndexTTS, Maya-2). `scripts/speech-suite-row2923.mjs` runs each one through `orvlet speech` (source entry) on a fixed sentence and writes word error rate (ASR: against the sentence; TTS: the output transcribed back by the `whisper` route), real-time factor and peak resident memory of the helper process per family. The HF transformers checkpoints `moonshine-ai/moonshine-streaming-tiny` and `nvidia/nemotron-3.5-asr-streaming-0.6b` have no mlx-audio loader (`model_type` `moonshine_streaming`, `nemotron3_5_asr`); use the folders above.

- Open speech routes (`voxcpm2`, `indextts`, `zonos2`, `fish-s2-pro`) run on `mlxtts`; `indextts2` runs on `indextts2` when an IndexTTS2 MLX runtime (`mlx-indextts` or `mlx-audio` with `indextts2` model support) and `PyYAML` are installed in the selected Python, and otherwise fails honestly with `missing-package` (never faking audio or falling back to macOS `say`). OpenAudio S1 Mini (`fishaudio/openaudio-s1-mini`) and Fish Audio S2.1 have no loader in `mlx-audio 0.6.4`; an unsupported `model_type` in `config.json` is refused before synthesis with `model-architecture-unsupported`.
- **Auto-discovery and `--route auto` (row 2991)**:
  - Configured local model roots are inspected read-only without network access: `--models-dir <dir>` (when passed), `ORVLET_SPEECH_MODELS`, `localSpeechModelsDirectory` in settings, `orvletModelsDirectory` (default `<dataRoot>/models`), and per-route path settings (`localSpeechVoxcpm2ModelPath`, `localSpeechIndexTtsModelPath`, `localSpeechIndexTts2ModelPath`, `localSpeechZonos2ModelPath`, `localSpeechFishS2ProModelPath`).
  - `orvlet speech routes [--models-dir <dir>] [--discover] [--json]` detects each local checkpoint's architecture from `config.json` / `config.yaml`, attributes its license (including on-disk `LICENSE.txt` / `README.md` metadata), sums on-disk checkpoint bytes, checks local companion dependencies (such as Zonos 2's Descript Audio Codec), and reports a memory-fit estimate (`estimateModelFit` against physical RAM).
  - `orvlet speech say` accepts explicit `--route voxcpm2|indextts|indextts2|zonos2|fish-s2-pro` (auto-resolving `--model-dir` from configured model folders when `--model-dir` is omitted) and `--route auto` (detecting the route from `--model-dir` when provided, or choosing the first discovered local route that fits memory: `voxcpm2` → `zonos2` → `fish-s2-pro` → `kokoro` for default-voice synthesis, or `indextts` → `qwen3-tts-clone` → `indextts2` when `--profile` or `--designed-voice` is given).
- **Deterministic synthesis and metrics**:
  - `orvlet speech say` accepts `--temperature <0..2>`, `--seed <int>`, and `--deterministic` (`--temperature 0 --seed 0`). When supported by the model (`voxcpm2` zero-noise CFM Euler ODE / seeded prior, `indextts` `make_sampler(temp=0)` greedy argmax, `zonos2` `temperature=0` argmax + `mx.random.key`, `fish-s2-pro` `temperature=0` argmax + seeded RAS window), the helper seeds Python/`numpy`/`mlx.core.random` and passes the deterministic sampling parameters.
  - Every `say` run reports `wavSha256` (SHA-256 of the written `.wav`), `seconds` (`audioDurationSeconds` from PCM frame count / `sampleRate`), `sampleRate`, `wallTimeSeconds`, `loadSeconds`, `elapsedSeconds` (generation compute seconds), and `realTimeFactor` (`elapsedSeconds / seconds`; below 1 is faster than real time), along with `architecture`, `deterministic`, `temperature`, and `seed`.
- **Honest dependency errors**: missing Python packages (`mlx-audio`, `transformers`, `sentencepiece`, `PyYAML`, `mlx-indextts`) fail with `missing-package`, and missing local companion checkpoints (Zonos 2's `mlx-community/descript-audio-codec-44khz` when absent from `<model-dir>/dac`, sibling `<models-root>/mlx-community--descript-audio-codec-44khz`, and the local Hugging Face cache) fail with `missing-dependency`. Orvlet never downloads packages or weights silently and never falls back to macOS `say`.

- The folder is checked before any process starts; a missing folder or file is refused with
  `model-missing:` and produces no audio. Only a Qwen3-TTS **Base** checkpoint takes a reference;
  CustomVoice and VoiceDesign checkpoints are refused with `model-not-reference-conditioned`. Only a
  **VoiceDesign** checkpoint designs a voice; any other is refused with `model-not-voice-design`.
- Kokoro also needs `misaki[en]` and the `en_core_web_sm` spaCy model in that Python; without them
  the helper refuses with `missing-package` instead of letting `misaki` download anything.
  `misaki`'s espeak-ng fallback (for words outside its dictionary) is probed in a child process
  first, because a broken espeak-ng install ends the process from C (the `espeakng-loader` 0.2.1
  macOS wheel looks for its data at its build path). When the probe fails the fallback is turned
  off, out-of-dictionary words are skipped, and the result reports `espeakFallback: false`. With
  `espeakng-loader` 0.2.4 (the version `misaki[en]` 0.9.4 resolves to today, its own bundled
  `libespeak-ng.dylib` and data) the probe passes, unknown words such as "Orvlet" are spoken from
  espeak-ng's phonemes and the result reports `espeakFallback: true` (receipt
  `docs/parity-workstreams/receipts/579-414-local-speech-app-20261020/`). Orvlet installs neither.
- The Python is `--python` or `ORVLET_AUDIO_PYTHON` (the same variable as `orvlet audio`).

## Helper

- The helper source is embedded in the CLI, written to a private temporary folder for each run,
  started with `python -I` in its own process group, and removed afterwards; its SHA-256 is part of
  every result. SIGINT/SIGTERM stop the group and keep no audio.
- Before importing any model code it replaces `socket.connect`/`connect_ex` so that every
  connection except loopback and Unix sockets raises `network-refused`, and sets `HF_HUB_OFFLINE=1`
  and `TRANSFORMERS_OFFLINE=1`. A route that tries to reach the network fails; it is never retried.
- Speech is written as 16-bit mono WAV at the model's rate to `<out>.part`, then renamed. The CLI
  never overwrites an existing `--out`. Results report route, model, licence, weights SHA-256,
  helper SHA-256, sample rate and duration.

## Voice profiles (row 1271)

- `orvlet speech profile create --name <text> --reference <clip.wav> --transcript <exact words>
  --consent "<statement>" [--source file|recording]`. The consent must be exactly: "I am the speaker
  in this recording and I consent to Orvlet creating a synthetic voice from it on this Mac."
  Anything else (or nothing) is a usage error and writes nothing.
- The clip is a WAV of 2–30 seconds (at most 16 MB). `--source` records whether it is an existing
  file the user chose or a recording made for the profile. The CLI never records: it opens no
  microphone.
- A profile is the folder `<data root>/voice-profiles/vp-<uuid>/` (data root: `ORVLET_STORAGE_DIR`,
  else `~/.orvlet`), mode 0700, holding `reference.wav` (the clip byte for byte, 0600) and
  `profile.json` (0600): name, creation time, the clip's SHA-256, size, rate, channels, duration and
  transcript, and the consent record (statement, time given, source, original file name). It is
  written through a staging folder and appears only when complete.
- `profile list` lists valid profiles; `profile delete <id>` removes the folder, clip included. Ids
  are validated and never used as paths.
- `say --route qwen3-tts-clone --profile <id>` loads the profile, refuses one whose consent record
  is missing or whose clip no longer matches its SHA-256, checks the model folder, and only then
  starts the helper with the stored clip and its transcript as the reference. The result names the
  profile, the clip's SHA-256 and the consent record. Nothing is uploaded.

## Desktop (rows 414, 579, 1271)

The desktop runs the **same CLI routes**: Electron Main starts the Orvlet CLI the app already runs
(`resolveOrvletCliProgram`, the agent bundle on Electron's Node) as `orvlet speech … --json`, in its
own process group, with `ORVLET_STORAGE_DIR` set to the Orvlet data root (so profiles are the CLI's
`<data root>/voice-profiles/`) and `ORVLET_AUDIO_PYTHON` set to the chosen Python. No model code runs
in Main or a renderer, and the renderer never names a Python, a model folder or a file path to run:
Main reads them from settings (`createLocalSpeechService`, `packages/services/src/local-speech/`;
IPC in `packages/desktop/src/main/localSpeechIpc.ts`). Cancelling (barge-in, Stop, a closed window)
sends SIGTERM to the CLI, which stops its helper group and keeps no audio. Each call starts a fresh
Python, so a sentence costs the model load (seconds); this is reported, not hidden.

Settings (all absent by default; an invalid stored value is dropped):

| Setting | Meaning |
| --- | --- |
| `localSpeechPython` | absolute path of a Python with `mlx-audio` (and `misaki[en]` + `en_core_web_sm` for Kokoro) |
| `localSpeechKokoroModelPath` | the Kokoro folder |
| `localSpeechSenseVoiceModelPath` | the SenseVoice folder |
| `localSpeechGraniteSpeech5ModelPath` | the Granite-Speech 5.0 470M TurboCTC folder (row 2415) |
| `localSpeechPhonon2ModelPath` | the Gradium Phonon 2 folder (row 2415) |
| `localSpeechMing3AsrModelPath` | the Ming 3.0 ASR tiny folder (row 2415) |
| `localSpeechCloneModelPath` | the Qwen3-TTS **Base** folder for voice profiles |
| `readAloudVoiceSource` | adds `kokoro`, `maya2`, `voxcpm2`, `zonos2`, `fish-s2-pro`, `voiceProfile` and `designedVoice` to `system` / `neural` |
| `readAloudKokoroVoice` | a Kokoro voice name (`af_heart` when absent) |
| `readAloudMaya2Voice`, `readAloudMaya2Language` | the Maya 2 speaker (`Ahana` when absent) and language (`hi` when absent) for Read aloud and voice mode (rows 2415, 2717) |
| `readAloudVoiceProfileId` | the profile (`vp-<uuid>`) Read aloud and voice mode speak with |
| `localSpeechVoiceDesignModelPath` | the Qwen3-TTS **VoiceDesign** folder that designs voices (row 1636) |
| `localSpeechMaya2ModelPath` | the Maya 2 Native folder (rows 2415, 2717) |
| `localSpeechModelsDirectory` | optional root folder scanned read-only for open speech checkpoints (`voxcpm2`, `indextts`, `indextts2`, `zonos2`, `fish-s2-pro`, `granite-speech5`, `phonon2`, `ming3-asr`; rows 2415, 2991) |
| `localSpeechVoxcpm2ModelPath`, `localSpeechIndexTtsModelPath`, `localSpeechIndexTts2ModelPath`, `localSpeechZonos2ModelPath`, `localSpeechFishS2ProModelPath` | explicit per-model checkpoint folder overrides for the open speech routes (row 2991) |
| `readAloudDesignedVoiceId` | the designed voice (`dv-<uuid>`) Read aloud and voice mode speak with when Voice type is `designedVoice` |
| `speechOutputGuardsEnabled` | local speech output guards on/off; off by default (row 2024, `specs/local-speech-output-guards-row-2024.md`) |
| `speechOutputSilenceDbfs`, `speechOutputSilenceMs` | silence threshold and minimum trailing silence |
| `speechOutputShortReplyRatio`, `speechOutputPitchJumpSemitones` | short-reply ratio and pitch-register jump threshold |
| `speechOutputMaxRedraws`, `speechOutputRedrawBudgetMs`, `speechOutputAllowedControls` | redraw bounds and the bracketed-control allowlist |
| `voiceDictationEngine` | adds `senseVoice`, `granite-speech5`, `phonon2` and `ming3-asr` |

Settings → Voice:

- **Local speech models**: Python, Kokoro, SenseVoice, Granite-Speech 5.0 470M TurboCTC, Gradium Phonon 2,
  Ming 3.0 ASR tiny and Qwen3-TTS Base folders, each chosen with the system picker. Choosing only saves the
  path; the CLI checks the folder when a route runs and its `model-missing:` / `missing-package` reason is
  shown as the failure. Nothing here is downloaded automatically, and every route shows a pre-download
  license disclosure (repository, size, license name, category, and terms summary) in the UI before a user
  fetches weights.
- **Open speech models** (rows 2415, 2991): lists **VoxCPM2**, **IndexTTS**, **IndexTTS2**, **Zonos 2** and **Fish Audio S2 Pro** alongside the open speech-to-text routes **Granite-Speech 5.0 470M TurboCTC**, **Gradium Phonon 2** and **Ming 3.0 ASR tiny**, with an optional shared speech models folder (`localSpeechModelsDirectory`), per-model folder pickers, and explicit pre-download license disclosure cards showing repository, download size, license name, category (permissive vs restrictive), and summary before any weights download. Main discovers local checkpoints read-only (`discoverOpenSpeechModels`), following symlinks via `stat`, verifying required metadata (`config.json`, `tokenizer.json` / route `requiredFiles`, and weights), reporting detected architecture, honest license attribution (including reading on-disk `LICENSE*`/`README.md`, restrictive terms on Fish Audio S2 Pro and IndexTTS2, and attribution terms on Gradium Phonon 2's CC-BY-4.0), on-disk size, memory-fit estimate for this Mac, companion dependency readiness, and a **Try voice** preview for zero-shot TTS routes (`voxcpm2`, `zonos2`, `fish-s2-pro`, `maya2`). `Read aloud → Voice type` offers `maya2`, `voxcpm2`, `zonos2` and `fish-s2-pro` alongside Kokoro, voice profiles and designed voices.
- **Coordinator verification** (`scripts/verify-open-speech-row2991.mjs`): runs serialized local discovery, deterministic synthesis (`--temperature 0 --seed 0`), WAV SHA-256 reproducibility, RTF measurement, and local ASR round-trip verification across the on-disk open speech checkpoints, writing a structured receipt JSON.
- **Qwen3-TTS neural voice** (row 2679): choosing "Neural voice (Qwen3-TTS, on this Mac)" as the
  Voice type shows the model's state and, when it is not installed, one **Download** control with the
  size and licence before anything is fetched (specs/neural-voice-synthesis.md); the transfer and the
  spoken result are proven in row 1189. Kokoro's voice list is every `voices/*.safetensors` in the
  chosen folder (the published model ships 54).
- **Read aloud → Voice type** adds "Kokoro (local model)" with a voice list from the folder's
  `voices/*.safetensors`, "Maya 2 Native (local model)" with speaker and language selectors (`Ahana`,
  `Aarav`, `Meera`, `Dev`; default `hi`, supports `en`, `hi`, `en-hi`), and "Voice profile (local model)" with the profile list.
  Read aloud and voice mode speak with the choice (the same `engineSpeechSelection` caller); **Try voice**
  speaks one sentence. When a Kokoro result reports `espeakFallback: false`, the row says so: words outside
  misaki's dictionary are skipped, not spoken, until the Python has a working espeak-ng. Orvlet does
  not fix or replace that install.
- **Voice profiles**: the consent statement is shown verbatim and must be ticked; then a name, the
  exact words spoken and the clip — **Import a recording…** (a WAV file the user chooses; source
  `file`) or **Record** (the existing voice capture path in record mode, Stop ends it, the clip goes to
  a private temporary file in Main and is offered for this profile only; source `recording`). Create
  runs `profile create`; the list shows name, length, consent source and time; Delete runs
  `profile delete` after a confirmation. Deleting the profile chosen as the voice switches Voice type
  back to System voices with a notice; a profile removed outside the app makes speech fail with the
  CLI's reason ("Unknown voice profile") instead of silently changing voices.
- **Transcription** adds "SenseVoice (local model), after you stop", "Granite-Speech 5.0 470M TurboCTC (local model), after you stop", "Gradium Phonon 2 (local model), after you stop", and "Ming 3.0 ASR tiny (local model), after you stop": dictation records exactly as the
  `orvletEngine` mode does, then Main writes the WAV to a private temporary file, resolves Python via
  configured path or `readAddonPython(dataRoot)`, runs
  `orvlet speech transcribe --route <sensevoice|granite-speech5|phonon2|ming3-asr>` with the configured or discovered model folder and route-appropriate `--language` (`sensevoice`/`ming3-asr`: `auto|en|zh|ja|ko|yue`; `phonon2`: `auto|en|fr|de|es|it|pt`; `granite-speech5`: `auto` or valid ISO-639 code), passes `language` safely to `model.generate` when accepted by `inspect.signature`, reports the resolved language in output, and removes the temporary file. Voice mode and the wake word
  are not heard with these batch local transcription routes; they keep their own engine (`specs/voice-conversation.md`). Remote dictation errors name all configured local transcription engines (`SenseVoice`, `Granite-Speech 5.0`, `Gradium Phonon 2`, `Ming 3.0 ASR`).

- **Designed voices** (row 1636): a description (one line, at most 500 characters) and a sample
  count (1–4, default 2); **Design voice** runs `orvlet speech voice design` with the VoiceDesign
  folder from settings (Main's `designVoice`; **Cancel** sends SIGTERM to the CLI, which keeps no
  preview). The samples are listed with **Play** (Main reads `<data root>/designed-voices/previews/
  <pv-id>/sample-<n>.wav`, ids validated, and the window plays it) and **Keep this voice** under a
  name (`voice save`, which removes the preview); **Discard** drops a preview. Kept voices are listed
  with their length and description, **Rename** (`voice rename`) and **Delete** (`voice delete` after
  a confirmation). No consent statement is shown: a designed voice is made from words, not from a
  recording. **Read aloud → Voice type** adds "Designed voice (local model)" with the kept voices;
  Read aloud and voice mode speak with it through the same speech renderer
  (`{route: "designedVoice", voiceId}` → `say --route qwen3-tts-clone --designed-voice <id>` with the
  Qwen3-TTS Base folder), and the voice panel's route line says "a designed voice (local model)".
  Deleting the chosen voice switches Voice type back to System voices with a notice. Main logs only
  outcomes, sample counts and timings, never the description or the spoken text.

- **Speech output guards** (row 2024): off by default. When on, Main measures each Kokoro, voice
  profile or designed-voice WAV before the window plays it: a silent take is stopped; a take that
  ended in silence, is shorter than the text's expected duration by the chosen ratio, or jumps pitch
  register is rendered again within the redraw count and time budget. Bracketed delivery controls
  stay in the text only when allowlisted. Every stop and redraw is reported in the render result
  (`guard.attempts[].reason`, `guard.droppedControls`), and Main logs only the reasons and counts.
  The mechanism, settings, bounds and limits are in
  `specs/local-speech-output-guards-row-2024.md`.

Test mode (unpackaged builds only): `ORVLET_LOCAL_SPEECH_TEST_KEEP_DIR=<absolute folder>` also writes
every rendered WAV there with its request, so an acceptance run (Chromium muted with `--mute-audio`)
keeps real speech as files instead of playing it on speakers. A packaged app ignores it. Main logs
only the route, length, timing and the espeak-ng state, never the text.

## Designed voices (row 1636)

A designed voice is a synthetic voice made from words, not from a person: no recording is involved,
so no consent statement is asked for, and a recording cannot be turned into a designed voice.

- `orvlet speech voice design --description <words> --model-dir <VoiceDesign dir> [--text <sentence>]
  [--samples 1-4] [--seed n]`: the description (one line, at most 500 characters, whitespace
  collapsed) is the VoiceDesign model's instruction. The helper speaks the preview sentence (default
  "Hello. This is how I sound when I read a reply to you on this Mac.", at most 300 characters) once
  per sample, seeding the model's sampler with `seed`, `seed+1`, … (default 1) so the samples differ
  and each can be made again. The model folder is checked first; a missing description, sample count
  or folder writes nothing and starts nothing.
- Samples are written into a staging folder that becomes `<data root>/designed-voices/previews/
  pv-<uuid>/` (0700) only when every sample exists, with `preview.json` (0600): description, sentence,
  route, model, licence, weights and helper SHA-256, and per sample its seed, length, rate and
  SHA-256. A failed or cancelled design keeps nothing.
- `voice save --preview <id> --sample <n> --name <text>` keeps one sample as
  `<data root>/designed-voices/dv-<uuid>/` (0700) with `voice.wav` (the sample byte for byte, 0600) and
  `voice.json` (0600: name, description, `origin: "designed"`, the design record with the sample's
  seed, and the clip's SHA-256, length and words). The sample must still match the SHA-256 the design
  recorded (`preview-changed` otherwise) and be 2–30 s long (`sample-length`), the range the Base
  model takes as a reference. The preview folder is removed once the voice is in place.
- `voice list`, `voice previews`, `voice rename <id> --name <text>` (written through a temporary file
  and a rename), `voice delete <id>` (removes the folder, clip included) and `voice discard <preview>`.
  Ids are validated and never used as paths.
- `say --route qwen3-tts-clone --designed-voice <id> --model-dir <Base dir>` speaks with the kept clip
  and its words as the Base model's reference, so the voice stays the same from reply to reply
  (re-running the VoiceDesign model for every reply would give a slightly different voice each time).
  A changed clip is refused (`reference-changed`) before any process starts; `--profile` and
  `--designed-voice` are exclusive. The result names the designed voice and its clip's SHA-256.
- The same helper rules apply: `python -I`, own process group, every non-loopback connection refused,
  HF offline variables set. Nothing is downloaded, uploaded or sent to a hosted voice service.

## Not provided

- Voice mode and the wake word do not hear with SenseVoice (dictation only).
- No persistent speech helper: every sentence starts the model again.
- Designed voices are compared with their description by median pitch only (no listener study).
  The engine's TTSKit route (`specs/neural-voice-synthesis.md`) is unchanged.
- Similarity of a synthesized voice to a real person is not measured; the acceptance compares pitch
  between two synthetic reference voices. A person's own recorded profile is the owner's live check.

## Verification

- `apps/orvlet-cli/packages/cli/test/speech-voice-design.row1636.test.ts` (built CLI bundle): the
  description, sample-count and VoiceDesign-folder refusals before any process starts; a helper
  failure or network refusal keeps no preview; preview records, private modes, save only of an
  unchanged design sample of 2–30 s, speech through the Base route with the kept clip, rename,
  list, delete and discard (stub Python). With `ORVLET_AUDIO_PYTHON` and `ORVLET_SPEECH_MODELS`
  (holding the VoiceDesign folder) it designs a deep and a bright voice under `sandbox-exec`
  denying all network, keeps one sample of each, speaks a reply in each with the Base model, checks
  the bright voice is at least 1.3x higher in median pitch in both the preview and the reply,
  transcribes the reply with SenseVoice and deletes one voice.

- `apps/orvlet-cli/packages/cli/test/speech-command.row1271.test.ts` (needs
  `node scripts/build-desktop-agent-cli.mjs`): consent, clip and transcript rules, the private
  profile store, list and delete; refusals of a missing model, a non-Base checkpoint, an unknown
  profile and a changed clip before any process starts; no overwrite; the helper's network refusal
  reported with no audio; Kokoro voice and SenseVoice folder checks (stub Python).
- With `ORVLET_AUDIO_PYTHON` and `ORVLET_SPEECH_MODELS` set, the same file runs the real models: two
  profiles from macOS system-voice clips synthesize a fixed sentence (one run under `sandbox-exec`
  denying all network), each output follows its reference's pitch, SenseVoice hears the sentence in
  the result, and a deleted profile no longer synthesizes; Kokoro speaks a sentence that SenseVoice
  transcribes back.
- Desktop (hermetic): `packages/services/test/localSpeechService.row1271.test.ts` runs the real
  `orvlet speech` command from source with a stub Python: Kokoro and voice-profile WAV bytes, SenseVoice
  text from a removed temporary WAV, profiles under the data root, refusals before any process, the
  CLI's reason, and cancellation ending the helper. `tests/desktop-local-speech-voice.row414.test.ts`:
  SenseVoice dictation and profile recordings in Main's voice controller (fake helper), the wake route
  and the settings/IPC contracts. `packages/ui/test/localSpeechSettings.row1271.test.tsx`: the
  Settings → Voice rows, the consent form and the shared speech renderer.
- Desktop (real app): `scripts/verify-local-speech-real-app.row1271.mjs` (isolated home, mock keychain,
  muted, test audio file, real models; `PART=settings` and `PART=loop`). `PART=settings` creates one
  profile from an imported WAV and one with Record, speaks with each through Try voice and with the
  recorded one through the chat's Read aloud button, deletes the imported one, and dictates with
  SenseVoice; afterwards it transcribes every kept WAV with SenseVoice and checks that each profile's
  renderings are closer in median pitch to its own reference clip than to the other one (two
  system voices, not a person).
- Desktop designed voices (hermetic): `packages/services/test/localSpeechDesignedVoices.row1636.test.ts`
  (the real `orvlet speech voice …` and `say --designed-voice` from source with a stub Python: design,
  sample read-back, keep, list, rename, speech with the Base folder and the kept clip, delete,
  refusals before any process, a cancelled design keeping nothing) and
  `packages/ui/test/designedVoicesSettings.row1636.test.tsx` (the Settings flow and the renderer).
- Desktop (real app): `tests/fixtures/local-speech-real-app.row1271.mjs` (run by
  `scripts/verify-local-speech-real-app.row1271.mjs`; isolated home, mock keychain, muted, test audio
  file, real models): `PART=settings`, `PART=loop`, and `PART=designed` (designs, keeps, renames and
  speaks a designed voice with the real VoiceDesign and Base models in Settings and in voice mode,
  restarts the app to check it persisted, deletes it, and records every request the window made).
- Desktop (real app): `tests/fixtures/local-speech-real-app.row1271.mjs` (isolated home, mock keychain,
  muted, test audio file, stubbed file picker, real models; `PART=settings` and `PART=loop`). The
  settings part creates one profile from an imported clip and one from Record, renders Try voice with
  each, uses Read aloud on a scripted assistant reply with the imported profile chosen (the renderer
  voice mode shares), deletes the chosen profile, and keeps the stored reference clips. Every kept WAV
  is transcribed with SenseVoice and has its median pitch measured beside its reference's.
- Owner live microphone: `docs/parity-workstreams/receipts/voice-owner-live-mic-20261020/RUN.md`.
