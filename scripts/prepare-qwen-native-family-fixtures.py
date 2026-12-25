#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Prepare the fixtures root for scripts/verify-qwen-native-family-acceptance.py.

See specs/qwen-runtime-acceptance.md. Downloads only the named public checkpoints at pinned Hub
revisions, verifies each file against the repository's LFS SHA-256 or Git blob ID, writes download
receipts, and generates the synthetic red/blue images, red video and known speech with their content
hashes. Preparation is separate from the runtime check: nothing here starts the engine.
"""

import argparse
import datetime
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import urllib.request
import zlib

KNOWN_SPEECH = "The blue bicycle is beside the old library. Please bring seven apples on Tuesday."

# folder -> (repository, revision, files or None for every file, receipt group)
CHECKPOINTS = {
    "qwen35-vision": ("mlx-community/Qwen3.5-0.8B-4bit", "da28692b5f139cb0ec58a356b437486b7dac7462", None, "model"),
    "qwen3-asr": ("ggml-org/Qwen3-ASR-0.6B-GGUF", "928ab958557df9aa2ef1c93e0e83c7ad0933fae2",
                  ["Qwen3-ASR-0.6B-Q8_0.gguf", "mmproj-Qwen3-ASR-0.6B-Q8_0.gguf"], "model"),
    "qwen3-embedding": ("Qwen/Qwen3-Embedding-0.6B", "97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3", None, "specialized"),
    "qwen3-embedding-gguf": ("Qwen/Qwen3-Embedding-0.6B-GGUF", "370f27d7550e0def9b39c1f16d3fbaa13aa67728",
                             ["Qwen3-Embedding-0.6B-Q8_0.gguf"], "specialized"),
    "qwen3-reranker": ("Qwen/Qwen3-Reranker-0.6B", "e61197ed45024b0ed8a2d74b80b4d909f1255473", None, "specialized"),
    "qwen2-moe": ("mlx-community/Qwen1.5-MoE-A2.7B-Chat-4bit", "cf116003d120c4216cf008eba169f98b95bdf3ee", None, "qwen2-moe"),
    # Text cases mlx-qwen38-27b and gguf-qwen35; revisions match specs/orvlet-engine-qwen38-27b-mlx-4bit.md
    # and the 2026-10-17 row 1457 catalog snapshot.
    "mlx-community--Qwen3.8-27B-4bit": ("mlx-community/Qwen3.8-27B-4bit", "10c35caafbb80f7dc6a7a432cdd11af10a6d4818",
                                        None, "model"),
    "qwen35-gguf": ("unsloth/Qwen3.5-4B-MTP-GGUF", "86835bf9949e4d14d6860f7910b1340ad4f271a9",
                    ["Qwen3.5-4B-UD-Q4_K_XL.gguf"], "model"),
    # Case no-native-port-family: a Qwen family (qwen3_tts) with no native port, the whole repository.
    "qwen3-tts": ("mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16", "1eccf1cb2519b5a4e8a95b5f0544f3303568164f",
                  None, "model"),
}


def digest(path, algorithm):
    value = hashlib.new(algorithm)
    if algorithm == "sha1":
        value.update(b"blob %d\0" % path.stat().st_size)
    with path.open("rb") as source:
        while block := source.read(4 << 20):
            value.update(block)
    return value.hexdigest()


def fetch_json(url):
    with urllib.request.urlopen(url, timeout=60) as response:
        return json.load(response)


def download(folder, root, receipts):
    repository, revision, wanted, group = CHECKPOINTS[folder]
    directory = root / "models" / folder
    directory.mkdir(parents=True, exist_ok=True)
    listing, pending = [], [""]
    while pending:
        prefix = pending.pop()
        url = f"https://huggingface.co/api/models/{repository}/tree/{revision}" + (f"/{prefix}" if prefix else "")
        for entry in fetch_json(url):
            (pending.append(entry["path"]) if entry["type"] == "directory" else listing.append(entry))
    files = []
    for entry in listing:
        if wanted is not None and entry["path"] not in wanted:
            continue
        target = directory / entry["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        source = f"https://huggingface.co/{repository}/resolve/{revision}/{entry['path']}"
        if not (target.is_file() and target.stat().st_size == entry["size"]):
            partial = target.with_name(target.name + ".partial")
            subprocess.run(["curl", "-sfL", "--retry", "3", "-C", "-", "-o", str(partial), source], check=True)
            partial.replace(target)
        sha256 = digest(target, "sha256")
        lfs = entry.get("lfs", {}).get("oid")
        if lfs is not None:
            assert sha256 == lfs, f"SHA-256 mismatch for {target}"
        else:
            assert digest(target, "sha1") == entry["oid"], f"Git blob mismatch for {target}"
        files.append({"path": entry["path"], "bytes": target.stat().st_size, "sha256": sha256,
                      "expectedSHA256": lfs, "expectedGitBlob": None if lfs else entry["oid"], "source": source})
    record = {"downloadedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(), "repository": repository,
              "revision": revision, "directory": str(directory), "files": files}
    receipts.setdefault(group, []).append(record)
    print(f"{folder}: {len(files)} files verified", flush=True)


def png(path, rgb, size=64):
    row = b"\0" + bytes(rgb) * size
    raw = zlib.compress(row * size, 9)
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
                     + chunk(b"IDAT", raw) + chunk(b"IEND", b""))


def fixtures(root):
    folder = root / "fixtures"
    folder.mkdir(parents=True, exist_ok=True)
    png(folder / "red.png", (230, 20, 20))
    png(folder / "blue.png", (20, 20, 230))
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=128x128:d=2:r=4",
                    "-pix_fmt", "yuv420p", "-c:v", "libx264", str(folder / "red.mp4")], check=True)
    subprocess.run(["/usr/bin/say", "-o", str(folder / "known-speech.aiff"), KNOWN_SPEECH], check=True)
    files = [{"name": name, "bytes": (folder / name).stat().st_size, "sha256": digest(folder / name, "sha256")}
             for name in ("red.png", "blue.png", "red.mp4", "known-speech.aiff")]
    (folder / "fixtures.json").write_text(json.dumps({"knownSpeechText": KNOWN_SPEECH, "files": files}, indent=2) + "\n")
    print("fixtures: 4 files written", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixtures-root", type=Path, required=True)
    parser.add_argument("--model", choices=sorted(CHECKPOINTS), action="append", default=[],
                        help="checkpoint folder to download (repeatable); none downloads nothing")
    args = parser.parse_args()
    root = args.fixtures_root.resolve()
    fixtures(root)
    names = {"model": "model-download-receipts.json", "specialized": "specialized-model-download-receipts.json",
             "qwen2-moe": "qwen2-moe-model-download-receipt.json"}
    receipts = {}
    for folder in args.model:
        download(folder, root, receipts)
    for group, records in receipts.items():
        path = root / names[group]
        previous = json.loads(path.read_text()) if path.is_file() else []
        previous = previous if isinstance(previous, list) else [previous]
        kept = [r for r in previous if r.get("directory") not in {x["directory"] for x in records}]
        path.write_text(json.dumps(kept + records, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
