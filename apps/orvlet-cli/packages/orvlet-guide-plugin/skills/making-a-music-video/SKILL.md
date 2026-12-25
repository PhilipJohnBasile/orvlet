---
name: making-a-music-video
description: "Takes a brief to a finished music video on this Mac: writes the lyrics, sings the song, cuts the shots to the beat and renders the film, all with local models."
when_to_use: "Use when the user asks for a music video, a song with visuals, or a lyric video from a brief. Not for sound effects or a plain song without a film."
---

# Making a music video, locally

Everything stays on this Mac; nothing is uploaded. Run the steps in order and stop at the first failure, telling the user which
step failed and why. Never substitute a hosted service.

## 0. Check what is installed
- YuE2 (song): either a `YuE2-3B-Q8_0.gguf` + `YuE2-Vae-F32.gguf` folder (Serveurperso/YuE2-GGUF) and a built yue2.cpp
  `yue-synth` (`ORVLET_YUE2_SYNTH`), or a `yue2-3b-*.gguf` + `yue2-vae-*.gguf` folder and a built `audiocpp_cli` (`ORVLET_AUDIOCPP`).
  Licence is **CC-BY-NC-4.0 (non-commercial)**: tell the user before you start and again when you deliver.
- Lyric timing: a `Qwen3-ForcedAligner-0.6B` folder and a Python with mlx-audio (`ORVLET_AUDIO_PYTHON`).
- A small chat model for lyrics (any chat `.gguf`, run through `llama-completion`).
- ffmpeg on the PATH (the shots are cut and rendered with it).
- A way to make shot visuals: stills from the local image route, or clips from the local LTX video route
  (`scripts/movie-routes/ltx-video-diffusers.py`; `--two-stage` for a half-resolution pass then a full-resolution refinement).
Missing pieces: say exactly which and stop. Do not download anything without the user's approval.

## 1. Brief
Ask for (or infer) theme, style tags (for example "English, indie pop, bright acoustic guitar, warm lead vocal"), length, and a look for the visuals.
Keep the song under three minutes.

## 2. Write the lyrics
`orvlet music lyrics --prompt "<theme>" --llm-gguf <chat.gguf> --out lyrics.txt`
Read the result back to the user and offer to edit it. The file must have `[Verse]` / `[Chorus]` section tags; the command refuses anything else.

## 3. Sing the song
`orvlet music generate --model-dir <YuE2 folder> --yue-synth <yue-synth> --style "<tags>" --lyrics-file lyrics.txt --duration 90 --out song.wav --json`
(or `--audiocpp <audiocpp_cli>` with the audio.cpp GGUF folder).
Report seconds and real-time factor. Optionally check the vocals with `orvlet music transcribe --audio song.wav --model-dir <ASR folder> --route granite-speech5`
and compare the transcript to the lyrics; say so if they differ a lot.

## 4. Time the shots
`orvlet music-video plan song.wav --lyrics lyrics.txt --out project.json --shot-beats 16 --min-shot 8 --max-shot 16 --align-lyrics --align-qwen3 <Qwen3-ForcedAligner folder> --json`
This analyses the beat, aligns the lyric lines with Qwen3-ForcedAligner and plans one shot per phrase. Report how many lines were heard;
without an aligner folder, leave out the two `--align` options and say the lyric timing is estimated. Read `project.json` for the shot ids and times.

## 5. Make each shot's visual
For every shot id, write a prompt from the lyric line and the look, make a still (or a short clip) with the local image or video route,
and attach it: `orvlet music-video regenerate project.json --shot <id> --visual <file> --reason "<why>"`.
Never use a real person's likeness without a recorded consent (`--consent-subject`, `--consent-by`); lip sync is not supported and is refused.

## 6. Render
`orvlet music-video render project.json --out film.mkv --size 1280x720` then
`orvlet music-video inspect project.json --video film.mkv --json` and report the duration, shot count and any warning.
Use .mkv or .mov (a .wav soundtrack cannot be copied into .mp4). Show the user the path. Mention the YuE2 licence once more.

## Honest limits
The song is a model's performance, not a recording of a person; shots are cut to the beat, not lip-synced; visuals are stills or short clips.
