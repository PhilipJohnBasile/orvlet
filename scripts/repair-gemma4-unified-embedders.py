#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Rebuild a 4-bit Gemma 4 Unified MLX checkpoint with full-precision multimodal embedders.

Row 1205 (specs/orvlet-engine-audio-input.md, "Checkpoint precision"): the LM Studio 4-bit
conversion of google/gemma-4-12B-it quantizes the encoder-free vision embedder's patch projection
and the vision projection to 4 bits. With those layers quantized the reference implementation
(mlx_vlm 0.6.13) and the Orvlet Engine both read a solid red image as black. The original
Apache-2.0 checkpoint stores them in bfloat16.

This script writes a NEW model folder (the source folder is never modified):
  * every tensor of the source checkpoint except the quantized vision projections, byte for byte;
  * the bfloat16 tensors of `--embedders` (a safetensors file holding the upstream
    `vision_embedder.*` and `embed_vision.*` tensors under MLX key names, see
    `--fetch-upstream`), checked against the source's own unquantized tensors so a different
    upstream revision is refused;
  * a matching model.safetensors.index.json and the source's other files.

`--with-audio-projection` also restores the bfloat16 audio projection.

`--fetch-upstream` downloads only those tensors (about 105 MB) from the public, ungated
google/gemma-4-12B-it model.safetensors with HTTP range requests. Nothing else is fetched.

Only the Python standard library is used. Usage:
  repair-gemma4-unified-embedders.py --fetch-upstream OUT.safetensors
  repair-gemma4-unified-embedders.py --source DIR --embedders OUT.safetensors --output NEWDIR
"""

import argparse
import hashlib
import json
import os
import shutil
import struct
import sys
import urllib.request

UPSTREAM = "https://huggingface.co/google/gemma-4-12B-it/resolve/main/model.safetensors"
# Tensors whose quantized form in the source is replaced; the rest of the vision embedder is
# already stored unquantized there and must match upstream exactly.
REPLACED = ("vision_embedder.patch_dense", "embed_vision.embedding_projection")
UPSTREAM_KEYS = (
    "vision_embedder.patch_dense.weight", "vision_embedder.patch_dense.bias",
    "vision_embedder.patch_ln1.weight", "vision_embedder.patch_ln1.bias",
    "vision_embedder.patch_ln2.weight", "vision_embedder.patch_ln2.bias",
    "vision_embedder.pos_embedding", "vision_embedder.pos_norm.weight",
    "vision_embedder.pos_norm.bias", "embed_vision.embedding_projection.weight",
    "embed_audio.embedding_projection.weight",
)
AUDIO = "embed_audio.embedding_projection"
CHUNK = 64 << 20


def read_header(path):
    with open(path, "rb") as handle:
        length = struct.unpack("<Q", handle.read(8))[0]
        if length <= 0 or length > 100 << 20:
            raise SystemExit(f"{path}: not a safetensors file")
        header = json.loads(handle.read(length))
    return header, 8 + length


def ranged(url, start, end):
    request = urllib.request.Request(url, headers={"Range": f"bytes={start}-{end - 1}"})
    with urllib.request.urlopen(request, timeout=600) as response:
        data = response.read()
    if len(data) != end - start:
        raise SystemExit(f"short range read {start}-{end}: {len(data)} bytes")
    return data


def write_safetensors(path, tensors):
    """tensors: list of (key, dtype, shape, source) where source is bytes or (file, offset, size)."""
    header, offset = {}, 0
    for key, dtype, shape, source in tensors:
        size = len(source) if isinstance(source, (bytes, bytearray)) else source[2]
        header[key] = {"dtype": dtype, "shape": shape, "data_offsets": [offset, offset + size]}
        offset += size
    header["__metadata__"] = {"format": "mlx"}
    encoded = json.dumps(header, separators=(",", ":")).encode()
    encoded += b" " * ((8 - len(encoded) % 8) % 8)
    with open(path, "xb") as out:
        out.write(struct.pack("<Q", len(encoded)))
        out.write(encoded)
        for _, _, _, source in tensors:
            if isinstance(source, (bytes, bytearray)):
                out.write(source)
                continue
            name, start, size = source
            with open(name, "rb") as handle:
                handle.seek(start)
                remaining = size
                while remaining:
                    block = handle.read(min(CHUNK, remaining))
                    if not block:
                        raise SystemExit(f"{name}: truncated tensor data")
                    out.write(block)
                    remaining -= len(block)
    return offset


def fetch_upstream(output):
    head = ranged(UPSTREAM, 0, 8)
    length = struct.unpack("<Q", head)[0]
    header = json.loads(ranged(UPSTREAM, 8, 8 + length))
    base = 8 + length
    tensors = []
    for key in UPSTREAM_KEYS:
        entry = header["model." + key]
        start, end = entry["data_offsets"]
        tensors.append((key, entry["dtype"], entry["shape"], ranged(UPSTREAM, base + start, base + end)))
    write_safetensors(output, tensors)
    print(json.dumps({"fetched": output, "bytes": os.path.getsize(output), "source": UPSTREAM,
                      "sha256": hashlib.sha256(open(output, "rb").read()).hexdigest()}))


def repair(source, embedders, output, with_audio=False):
    replaced_prefixes = REPLACED + ((AUDIO,) if with_audio else ())
    if os.path.exists(output):
        raise SystemExit(f"{output} already exists; choose a new folder")
    config = json.load(open(os.path.join(source, "config.json")))
    if config.get("model_type") != "gemma4_unified":
        raise SystemExit("the source is not a gemma4_unified checkpoint")
    index = json.load(open(os.path.join(source, "model.safetensors.index.json")))
    upstream, upstream_base = read_header(embedders)
    shards = sorted(set(index["weight_map"].values()))
    staging = output + ".partial"
    os.makedirs(staging)
    try:
        weight_map, replaced = {}, []
        for shard in shards:
            path = os.path.join(source, shard)
            header, base = read_header(path)
            kept = []
            for key, entry in sorted(header.items(), key=lambda item: item[1]["data_offsets"][0] if item[0] != "__metadata__" else -1):
                if key == "__metadata__":
                    continue
                start, end = entry["data_offsets"]
                if any(key.startswith(prefix + ".") for prefix in replaced_prefixes):
                    replaced.append(key)
                    continue
                if key in upstream:
                    # An unquantized tensor the upstream file also holds: the bytes must match.
                    with open(path, "rb") as handle, open(embedders, "rb") as other:
                        handle.seek(base + start)
                        u_start, u_end = upstream[key]["data_offsets"]
                        other.seek(upstream_base + u_start)
                        if handle.read(end - start) != other.read(u_end - u_start):
                            raise SystemExit(f"{key} differs from upstream; refusing a mixed revision")
                kept.append((key, entry["dtype"], entry["shape"], (path, base + start, end - start)))
            write_safetensors(os.path.join(staging, shard), kept)
            weight_map.update({key: shard for key, *_ in kept})
        extra = "model-orvlet-bf16-vision-embedders.safetensors"
        added = []
        for prefix in replaced_prefixes:
            for key, entry in upstream.items():
                if key.startswith(prefix + "."):
                    start, end = entry["data_offsets"]
                    added.append((key, entry["dtype"], entry["shape"], (embedders, upstream_base + start, end - start)))
        if not added or not replaced:
            raise SystemExit("nothing to replace")
        write_safetensors(os.path.join(staging, extra), added)
        weight_map.update({key: extra for key, *_ in added})
        json.dump({"metadata": index.get("metadata", {}), "weight_map": dict(sorted(weight_map.items()))},
                  open(os.path.join(staging, "model.safetensors.index.json"), "w"), indent=1)
        for name in os.listdir(source):
            if name.endswith(".safetensors") or name == "model.safetensors.index.json":
                continue
            shutil.copy2(os.path.join(source, name), os.path.join(staging, name))
        with open(os.path.join(staging, "ORVLET-REPAIR.json"), "w") as note:
            json.dump({"source": os.path.abspath(source), "upstream": UPSTREAM, "removed": sorted(replaced),
                       "added": sorted(key for key, *_ in added)}, note, indent=1)
        os.rename(staging, output)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    print(json.dumps({"output": output, "removed": len(replaced), "added": len(added)}))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--fetch-upstream", metavar="OUT")
    parser.add_argument("--source")
    parser.add_argument("--embedders")
    parser.add_argument("--output")
    parser.add_argument("--with-audio-projection", action="store_true",
                        help="also restore the bfloat16 audio projection (embed_audio)")
    args = parser.parse_args()
    if args.fetch_upstream:
        fetch_upstream(args.fetch_upstream)
    elif args.source and args.embedders and args.output:
        repair(args.source, args.embedders, args.output, args.with_audio_projection)
    else:
        parser.error("give --fetch-upstream OUT, or --source, --embedders and --output")


if __name__ == "__main__":
    sys.exit(main())
