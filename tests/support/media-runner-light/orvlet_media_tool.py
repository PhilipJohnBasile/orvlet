#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# A small, dependency-free media tool for the lightweight row 1565 runner proof
# (tests/media-tool-routes-light.row1565.mts). It implements the user-declared tool contract
# `orvlet.media-tool/1`: reads <job>/request.json, writes regular files in <job>/out and an
# optional report.json. It intentionally uses no learned weights: images are a deterministic
# procedural poster, audio/music are synthesized tones and video is an ffmpeg pan/zoom of the
# stage-1 image. The example learned-model tool remains scripts/media-tools/orvlet_media_tool.py.
import json
import math
import os
import struct
import subprocess
import sys
import wave
import zlib


def write_png(path, width, height, seed):
    rows = []
    for y in range(height):
        row = bytearray([0])
        for x in range(width):
            r = (x * 255 // max(1, width - 1) + seed * 13) % 256
            g = (y * 255 // max(1, height - 1) + seed * 29) % 256
            b = ((x * y) // max(1, width + height) + seed * 47) % 256
            row += bytes((r, g, b))
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    with open(path, "wb") as out:
        out.write(b"\x89PNG\r\n\x1a\n")
        out.write(chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)))
        out.write(chunk(b"IDAT", zlib.compress(raw, 6)))
        out.write(chunk(b"IEND", b""))


def write_wav(path, seconds, seed, rate=44100, channels=2):
    frames = int(seconds * rate)
    tones = [220.0 * (1 + (seed % 5) * 0.25), 277.18 * (1 + (seed % 3) * 0.2), 329.63]
    with wave.open(path, "wb") as out:
        out.setnchannels(channels)
        out.setsampwidth(2)
        out.setframerate(rate)
        data = bytearray()
        for index in range(frames):
            t = index / rate
            value = sum(0.18 * math.sin(2 * math.pi * tone * t) for tone in tones)
            sample = int(max(-1.0, min(1.0, value)) * 32767)
            data += struct.pack("<h", sample) * channels
        out.writeframes(bytes(data))


def main():
    modality = sys.argv[1] if len(sys.argv) > 1 else "image"
    job = sys.argv[-1]
    with open(os.path.join(job, "request.json"), "r", encoding="utf-8") as source:
        request = json.load(source)
    out = os.path.join(job, "out")
    os.makedirs(out, exist_ok=True)
    job_id = request.get("jobId", "job")
    count = int(request.get("count", 1))
    seed = int((request.get("settings") or {}).get("seed", 1))
    prompt = request.get("prompt", "")
    outputs = []
    if modality == "image":
        for index in range(count):
            name = f"{job_id}-image-{index + 1}.png"
            write_png(os.path.join(out, name), 320, 240, seed + index)
            outputs.append(name)
    elif modality == "video":
        inputs = request.get("inputs") or []
        if not inputs:
            raise SystemExit("video needs the stage-1 image as an input")
        source = os.path.join(job, inputs[0])
        name = f"{job_id}-video-1.mp4"
        subprocess.run(
            [
                "ffmpeg", "-y", "-loglevel", "error", "-loop", "1", "-i", source,
                "-vf", "scale=320:240,zoompan=z='min(zoom+0.003,1.25)':d=8:s=320x240",
                "-t", "1", "-r", "8", "-pix_fmt", "yuv420p", os.path.join(out, name),
            ],
            check=True,
        )
        outputs.append(name)
    elif modality in ("music", "audio"):
        name = f"{job_id}-{modality}-1.wav"
        seconds = float(request.get("durationSeconds") or 2)
        write_wav(os.path.join(out, name), max(0.25, min(seconds, 30)), seed)
        outputs.append(name)
    else:
        raise SystemExit(f"unsupported modality {modality}")
    with open(os.path.join(job, "report.json"), "w", encoding="utf-8") as report:
        json.dump(
            {
                "model": "orvlet lightweight procedural tool",
                "license": "Apache-2.0",
                "seed": seed,
                "device": "cpu",
                "prompt": prompt,
                "outputs": outputs,
            },
            report,
        )


if __name__ == "__main__":
    main()
