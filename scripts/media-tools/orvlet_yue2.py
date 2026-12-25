#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""YuE2 music tool for Orvlet media tool routes (specs/yue2-music-row2671.md, contract orvlet.media-tool/1).

  orvlet_yue2.py --yue-dir YUE2_CPP_BUILD_PARENT --models-dir GGUF_DIR [--lyrics-model MLX_LM_DIR] JOB_DIR

request.json: prompt = style tags; settings.lyrics = the lyrics, or settings.writeLyrics = true to have the small local
language model (--lyrics-model, mlx-lm) write them from the prompt first; settings.seconds (10-120).
Runs yue2.cpp (MIT, GGML Metal) offline: YuE2-3B Q8_0 backbone + VAE. Output: out/song.wav (48 kHz stereo).
Transcribe: orvlet_yue2.py transcribe --yue-dir D --models-dir M AUDIO.wav  prints the score yue-transcribe produces.
"""
import argparse
import json
import os
import subprocess
import sys
import time

CONTRACT = "orvlet.media-tool/1"


class ToolError(Exception):
    pass


def write_lyrics(model_dir, style):
    from mlx_lm import generate, load

    model, tokenizer = load(model_dir)
    messages = [{"role": "user", "content": f"Write song lyrics for this style: {style}. Output two verses and a chorus as plain lines under the headers [verse], [chorus], [verse]. No other text."}]
    prompt = tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=False, enable_thinking=False)
    text = generate(model, tokenizer, prompt=prompt, max_tokens=300, verbose=False)
    return text.replace("<think>", "").replace("</think>", "").strip()


def paths(args):
    build = os.path.join(args.yue_dir, "build")
    models = args.models_dir
    return {"synth": os.path.join(build, "yue-synth"), "transcribe": os.path.join(build, "yue-transcribe"),
            "backbone": os.path.join(models, "YuE2-3B-Q8_0.gguf"), "vae": os.path.join(models, "YuE2-Vae-F32.gguf")}


def run_job(args):
    job = os.path.realpath(args.job_dir)
    out_dir = os.path.join(job, "out")
    os.makedirs(out_dir, exist_ok=True)
    report = {"contract": CONTRACT, "kind": "music", "engine": "yue2.cpp (GGML Metal)", "model": "m-a-p/YuE2-3B Q8_0", "license": "CC-BY-NC-4.0", "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    try:
        request = json.load(open(os.path.join(job, "request.json"), encoding="utf-8"))
        if request.get("contract") != CONTRACT or not isinstance(request.get("prompt"), str) or not request["prompt"].strip():
            raise ToolError("request.json needs a prompt (the style tags).")
        settings = request.get("settings") or {}
        seconds = float(settings.get("seconds", 30))
        if not 10 <= seconds <= 120:
            raise ToolError("seconds must be between 10 and 120.")
        lyrics = settings.get("lyrics")
        lyric_seconds = 0.0
        if not lyrics and settings.get("writeLyrics") is True:
            if not args.lyrics_model:
                raise ToolError("writeLyrics needs --lyrics-model (a local mlx-lm model folder).")
            started = time.time()
            lyrics = write_lyrics(args.lyrics_model, request["prompt"])
            lyric_seconds = time.time() - started
            report["lyricsWrittenBy"] = os.path.basename(os.path.normpath(args.lyrics_model))
        if not lyrics:
            raise ToolError("Give settings.lyrics or settings.writeLyrics=true.")
        p = paths(args)
        for key in ("synth", "backbone", "vae"):
            if not os.path.isfile(p[key]):
                raise ToolError(f"Missing {os.path.basename(p[key])}.")
        seed = int(settings.get("seed", 1))
        body = {"style": request["prompt"], "lyrics": lyrics, "cot": "full", "duration": seconds, "lm_seed": seed, "seed": seed, "output_format": "wav16"}
        req = os.path.join(job, "yue-request.json")
        json.dump(body, open(req, "w"))
        song = os.path.join(out_dir, "song.wav")
        started = time.time()
        run = subprocess.run([p["synth"], "--model", p["backbone"], "--vae", p["vae"], "--request", req, "--out", song, "--score", os.path.join(job, "score.abc")], capture_output=True, text=True)
        if run.returncode != 0 or not os.path.isfile(song):
            raise ToolError(f"yue-synth failed: {(run.stderr or run.stdout)[-600:]}")
        elapsed = time.time() - started
        for name in os.listdir(out_dir):
            if name != "song.wav":  # yue-synth also writes a JSON sidecar; keep it out of the route outputs
                os.replace(os.path.join(out_dir, name), os.path.join(job, name))
        report.update({"seed": seed, "seconds": seconds, "lyrics": lyrics, "lyricsSeconds": round(lyric_seconds, 2), "generateSeconds": round(elapsed, 2), "realTimeFactor": round(elapsed / seconds, 3), "bytes": os.path.getsize(song)})
        report["ok"] = True
        return 0
    except Exception as error:
        for name in os.listdir(out_dir):
            os.remove(os.path.join(out_dir, name))
        report.update({"ok": False, "error": (str(error) if isinstance(error, ToolError) else f"{type(error).__name__}: {error}")[:1500]})
        print(report["error"], file=sys.stderr)
        return 2
    finally:
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        json.dump(report, open(os.path.join(job, "report.json"), "w", encoding="utf-8"), indent=2)


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "transcribe":
        t = argparse.ArgumentParser(prog="orvlet_yue2.py transcribe")
        t.add_argument("--yue-dir", required=True)
        t.add_argument("--models-dir", required=True)
        t.add_argument("audio")
        args = t.parse_args(sys.argv[2:])
        import tempfile

        score = os.path.join(tempfile.mkdtemp(prefix="orvlet-yue-"), "score.abc")
        run = subprocess.run([paths(args)["transcribe"], "--model", os.path.join(args.models_dir, "SheetSage2-Q8_0.gguf"), "--audio", args.audio, "--out", score], capture_output=True, text=True)
        if run.returncode != 0 or not os.path.isfile(score):
            print(run.stderr[-600:], file=sys.stderr)
            return 2
        print(open(score, encoding="utf-8").read())
        return 0
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--yue-dir", required=True)
    parser.add_argument("--models-dir", required=True)
    parser.add_argument("--lyrics-model")
    parser.add_argument("job_dir")
    return run_job(parser.parse_args())


if __name__ == "__main__":
    sys.exit(main())
