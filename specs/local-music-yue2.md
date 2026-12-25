# Local music with YuE2 (row 2671)

`orvlet music` makes a song on this Mac from lyrics and a style, with the YuE2-3B model through
audio.cpp (Apache-2.0 C++ engine, GGUF weights). Nothing is downloaded or uploaded; the user places the
GGUF folder and a built `audiocpp_cli`.

## Commands

- `music lyrics --prompt <theme> --llm-gguf <file>`: a small local language model (any chat GGUF run
  through `llama-completion`, for example Qwen3-1.7B) writes section-tagged lyrics. The answer is
  normalised (`**Verse 1**` becomes `[Verse]`); an answer with no section tag is refused and never passed on.
- `music generate --model-dir <folder> --style <tags> (--lyrics-file | --lyrics-prompt + --llm-gguf) --out <wav>`:
  runs `audiocpp_cli --task gen --family yue2` (`cot=off|full`, seed, steps). The result reports the weight
  and output SHA-256, audio seconds, wall seconds and the real-time factor.
- `music generate ... --yue-synth <yue-synth>` (or `ORVLET_YUE2_SYNTH`; row 2529): the same command through
  yue2.cpp (MIT, `github.com/ServeurpersoCom/yue2.cpp`) with the `Serveurperso/YuE2-GGUF` files
  (`YuE2-3B-Q8_0.gguf`, `YuE2-Vae-F32.gguf`; `--main-gguf`/`--vae-gguf` override). A request file
  `{style, lyrics, cot (default full), duration (10-300 s, --duration, default 120), lm_seed, seed, output_format: wav16}`
  is written next to the output and removed afterwards; the result carries the same fields. `--audiocpp` wins
  when both are given. The Songs panel's score-conditioned path is in `specs/audio-studio.md`.
- `music transcribe --audio <wav> --model-dir <folder> [--route granite-speech5|phonon2|ming3-asr]`: a reference
  transcript through the local speech routes (`specs/local-speech-routes.md`).

## Licence

YuE2-3B is CC-BY-NC-4.0: non-commercial. Every `generate` result and the help text show this before and after use.

## Not provided

- A desktop music page. The CLI is the first surface; a page that drives the same helpers is the next step.
- Melody-conditioned (`cot=melody`) and score-conditioned generation, LoRA adapters.

## Transcribe in the app (row 2671)

Settings → Media has a **Transcribe** tab. `IMediaCreationService.listTranscribeRoutes` offers the local music tool routes whose
note contains the word `transcribe`; `transcribe({workspace, routeId, audioPath})` runs that route's tool as
`<python> <tool.py> transcribe --yue-dir D --models-dir M <audio>` (only those two flags are copied from the route command) and
returns the tool's stdout (an ABC score for `scripts/media-tools/orvlet_yue2.py`). The audio must resolve inside the project
(links out of it are refused) and be at most 200 MB; one run, no retry, no job record. The Local Host owns it like every media call.
