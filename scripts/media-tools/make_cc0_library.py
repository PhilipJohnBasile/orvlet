#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Builds a CC0 sample library for orvlet_media_tool.py sound (specs/media-tool-routes.md).

  make_cc0_library.py PACK_DIR OUT_DIR --source URL --author NAME --pack-sha256 HEX [--rate 48000]

PACK_DIR is an extracted sound pack whose licence file says CC0 (for example Kenney's "Impact
Sounds", https://kenney.nl/assets/impact-sounds). Every .ogg/.wav/.flac file is converted by the
local ffmpeg to mono 16-bit PCM at the rate, tagged from its file name (plus a few plain-English
synonyms), and listed in OUT_DIR/library.json with its SHA-256, source, author and licence. The tool
refuses a pack whose licence text does not name CC0. Nothing is downloaded here.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

SYNONYMS = {
    "wood": ["door", "knock", "thud", "slam"],
    "plank": ["door", "knock", "board"],
    "punch": ["hit", "punch", "slam"],
    "soft": ["thud", "drop", "fall"],
    "metal": ["clang", "crash", "hit"],
    "glass": ["crash", "break", "shatter"],
    "footstep": ["step", "walk", "footsteps"],
    "bell": ["ring", "chime"],
    "generic": ["hit", "tap", "click"],
}


def tags_for(name):
    words = [part.lower() for part in re.split(r"[_\d]+|(?=[A-Z])", name) if part and part.isalpha()]
    tags = set(words)
    for word in words:
        tags.update(SYNONYMS.get(word, []))
    if "impact" in tags:
        tags.add("impact")
    return sorted(tags)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("pack")
    parser.add_argument("out")
    parser.add_argument("--source", required=True)
    parser.add_argument("--author", required=True)
    parser.add_argument("--pack-sha256", required=True)
    parser.add_argument("--rate", type=int, default=48000, choices=[44100, 48000])
    args = parser.parse_args()
    licence = ""
    for name in os.listdir(args.pack):
        if name.lower().startswith("licen"):
            licence += open(os.path.join(args.pack, name), encoding="utf-8", errors="replace").read()
    if "CC0" not in licence and "publicdomain/zero" not in licence:
        print("The pack's licence file does not say CC0; nothing was built.", file=sys.stderr)
        return 2
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        print("ffmpeg is not installed.", file=sys.stderr)
        return 2
    os.makedirs(args.out, exist_ok=True)
    samples = []
    for base, _dirs, files in os.walk(args.pack):
        for name in sorted(files):
            stem, extension = os.path.splitext(name)
            if extension.lower() not in (".ogg", ".wav", ".flac"):
                continue
            target = f"{stem}.wav"
            subprocess.run(
                [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", os.path.join(base, name), "-ac", "1", "-ar", str(args.rate), "-c:a", "pcm_s16le", "-map_metadata", "-1", "-fflags", "+bitexact", os.path.join(args.out, target)],
                check=True,
            )
            digest = hashlib.sha256(open(os.path.join(args.out, target), "rb").read()).hexdigest()
            samples.append({
                "id": f"kenney-{stem}" if "kenney" in args.author.lower() else stem,
                "file": target,
                "tags": tags_for(stem),
                "license": "CC0-1.0",
                "source": f"{args.source} ({name}; pack SHA-256 {args.pack_sha256})",
                "author": args.author,
                "sha256": digest,
                "gainDb": -6,
            })
    with open(os.path.join(args.out, "library.json"), "w", encoding="utf-8") as handle:
        json.dump({"license": "CC0-1.0", "licenceText": licence.strip()[:2000], "samples": samples}, handle, indent=2)
    print(f"{len(samples)} CC0 samples in {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
