# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Qwen3.5 text MTP-1 checkpoint and adapter helpers for Train and export.

This module is deliberately importable without MLX. It performs the cheap, strict
architecture preflight before the worker allocates model tensors. The training
entry point imports MLX only after this contract has been checked.
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
import struct
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

FORMAT = "orvlet.mtp-adapter"
FORMAT_VERSION = 1
SUPPORTED_MODEL_TYPE = "qwen3_5"
SUPPORTED_MTP_DEPTH = 1
SIDECAR_NAME = "mtp.safetensors"
MANIFEST_NAME = "orvlet-mtp-adapter.json"
WEIGHTS_NAME = "mtp-adapters.safetensors"
MTP_LORA_TARGETS = frozenset({
    "fc",
    "layers.0.self_attn.q_proj",
    "layers.0.self_attn.k_proj",
    "layers.0.self_attn.v_proj",
    "layers.0.self_attn.o_proj",
    "layers.0.mlp.gate_proj",
    "layers.0.mlp.up_proj",
    "layers.0.mlp.down_proj",
})
_DTYPE_BYTES = {"F16": 2, "BF16": 2, "F32": 4, "U32": 4}
# Linear modules of the MTP head, by their sidecar prefix. Each is stored dense or, in a converted
# MLX sidecar, as an affine-quantized (weight, scales, biases) triple.
_MTP_LINEARS = (
    "mtp.fc",
    "mtp.layers.0.self_attn.q_proj",
    "mtp.layers.0.self_attn.k_proj",
    "mtp.layers.0.self_attn.v_proj",
    "mtp.layers.0.self_attn.o_proj",
    "mtp.layers.0.mlp.gate_proj",
    "mtp.layers.0.mlp.up_proj",
    "mtp.layers.0.mlp.down_proj",
)
_MAX_CONFIG_BYTES = 2 << 20
_MAX_HEADER_BYTES = 64 << 20
_HASH_CHUNK_BYTES = 4 << 20
_TOKENIZER_FILES = frozenset({
    "tokenizer.json",
    "tokenizer_config.json",
    "special_tokens_map.json",
    "added_tokens.json",
    "vocab.json",
    "merges.txt",
    "vocab.txt",
    "spiece.model",
    "sentencepiece.bpe.model",
    "chat_template.jinja",
})


class MTPCompatibilityError(ValueError):
    """The local checkpoint cannot be used by the shipped Qwen MTP path."""


@dataclass(frozen=True)
class CheckpointContract:
    model_type: str
    mtp_depth: int
    dedicated_embeddings: bool
    config: dict[str, Any]
    sidecar: Path
    tensor_shapes: dict[str, tuple[int, ...]]
    checkpoint_sha256: str
    tokenizer_sha256: str
    manifest: tuple[dict[str, Any], ...]
    # Linear modules stored quantized in the sidecar (module paths without the ``mtp.`` prefix),
    # their affine quantization, and the dense modules that receive LoRA. Quantized modules stay
    # frozen: a delta on them could not be fused back without re-quantizing the head.
    quantized_linears: frozenset[str] = frozenset()
    quantization: dict[str, Any] | None = None
    lora_targets: frozenset[str] = MTP_LORA_TARGETS


def _object_without_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise MTPCompatibilityError(f"Checkpoint metadata repeats the key {key!r}.")
        result[key] = value
    return result


def _read_bounded_json(path: Path) -> dict[str, Any]:
    try:
        before = path.lstat()
        if stat.S_ISLNK(before.st_mode) or not stat.S_ISREG(before.st_mode) or before.st_size > _MAX_CONFIG_BYTES:
            raise MTPCompatibilityError(f"{path.name} must be a bounded regular file.")
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as handle:
            info = os.fstat(handle.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_size > _MAX_CONFIG_BYTES or
                    (before.st_dev, before.st_ino, before.st_size) != (info.st_dev, info.st_ino, info.st_size)):
                raise MTPCompatibilityError(f"{path.name} is not a bounded regular file.")
            raw = handle.read(_MAX_CONFIG_BYTES + 1)
        if len(raw) > _MAX_CONFIG_BYTES:
            raise MTPCompatibilityError(f"{path.name} is not a bounded regular file.")
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_object_without_duplicate_keys)
    except MTPCompatibilityError:
        raise
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        raise MTPCompatibilityError(f"{path.name} is missing or invalid JSON.") from error
    if not isinstance(value, dict):
        raise MTPCompatibilityError(f"{path.name} must contain a JSON object.")
    return value


def read_safetensors_header(path: Path) -> dict[str, tuple[str, tuple[int, ...], tuple[int, int]]]:
    """Read and validate only the safetensors header; tensor bodies stay untouched."""
    try:
        before = path.lstat()
        if stat.S_ISLNK(before.st_mode) or not stat.S_ISREG(before.st_mode):
            raise MTPCompatibilityError("The MTP sidecar must be a regular local file.")
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as handle:
            info = os.fstat(handle.fileno())
            if (not stat.S_ISREG(info.st_mode) or
                    (before.st_dev, before.st_ino, before.st_size) != (info.st_dev, info.st_ino, info.st_size)):
                raise MTPCompatibilityError("The MTP sidecar must be a regular local file.")
            size = info.st_size
            prefix = handle.read(8)
            if len(prefix) != 8:
                raise MTPCompatibilityError("The MTP sidecar is not a safetensors file.")
            header_size = struct.unpack("<Q", prefix)[0]
            if not 2 <= header_size <= _MAX_HEADER_BYTES or header_size + 8 > size:
                raise MTPCompatibilityError("The MTP sidecar has an invalid safetensors header size.")
            raw_header = handle.read(header_size)
    except MTPCompatibilityError:
        raise
    except OSError as error:
        raise MTPCompatibilityError("The MTP sidecar is missing or unreadable.") from error

    try:
        header = json.loads(raw_header, object_pairs_hook=_object_without_duplicate_keys)
    except (UnicodeError, json.JSONDecodeError) as error:
        raise MTPCompatibilityError("The MTP sidecar has an invalid safetensors header.") from error
    if not isinstance(header, dict):
        raise MTPCompatibilityError("The MTP sidecar header must be an object.")

    data_bytes = size - 8 - header_size
    tensors: dict[str, tuple[str, tuple[int, ...], tuple[int, int]]] = {}
    ranges: list[tuple[int, int]] = []
    for name, item in header.items():
        if name == "__metadata__":
            if not isinstance(item, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in item.items()):
                raise MTPCompatibilityError("The MTP sidecar metadata must map strings to strings.")
            continue
        if not isinstance(name, str) or not isinstance(item, dict):
            raise MTPCompatibilityError("The MTP sidecar contains an invalid tensor entry.")
        dtype, shape, offsets = item.get("dtype"), item.get("shape"), item.get("data_offsets")
        if (not isinstance(dtype, str) or not isinstance(shape, list) or
                any(type(dimension) is not int or dimension <= 0 for dimension in shape) or
                not isinstance(offsets, list) or len(offsets) != 2 or
                any(type(offset) is not int for offset in offsets)):
            raise MTPCompatibilityError(f"The MTP sidecar tensor {name!r} has invalid metadata.")
        start, end = offsets
        if start < 0 or end <= start or end > data_bytes:
            raise MTPCompatibilityError(f"The MTP sidecar tensor {name!r} has invalid data offsets.")
        element_count = 1
        for dimension in shape:
            element_count *= dimension
        if dtype not in _DTYPE_BYTES or end - start != element_count * _DTYPE_BYTES[dtype]:
            raise MTPCompatibilityError(f"The MTP sidecar tensor {name!r} has an unsupported dtype or byte length.")
        ranges.append((start, end))
        tensors[name] = (dtype, tuple(shape), (start, end))
    ranges.sort()
    if (any(current[0] != previous[1] for previous, current in zip(ranges, ranges[1:])) or
            not ranges or ranges[0][0] != 0 or ranges[-1][1] != data_bytes):
        raise MTPCompatibilityError("The MTP sidecar tensor offsets do not cover its data section exactly.")
    if not tensors:
        raise MTPCompatibilityError("The MTP sidecar contains no tensors.")
    return tensors


def _text_config(root: dict[str, Any]) -> dict[str, Any]:
    text = root.get("text_config", root)
    if not isinstance(text, dict):
        raise MTPCompatibilityError("The checkpoint text_config must be an object.")
    model_type = text.get("model_type", root.get("model_type"))
    # A nested Qwen3.5 config names its text half ``qwen3_5_text``; the checkpoint is still qwen3_5.
    nested_text = text is not root and model_type == "qwen3_5_text" and root.get("model_type") == SUPPORTED_MODEL_TYPE
    if model_type != SUPPORTED_MODEL_TYPE and not nested_text:
        raise MTPCompatibilityError("MTP adapters currently require a qwen3_5 text checkpoint.")
    if root.get("vision_config"):
        raise MTPCompatibilityError("MTP adapters currently require a Qwen3.5 text checkpoint without a vision tower.")
    return text


def _quantization(root: dict[str, Any]) -> dict[str, Any] | None:
    """The checkpoint's affine MLX quantization, which a converted sidecar's quantized linears share."""
    value = root.get("quantization")
    if value is None:
        return None
    if (not isinstance(value, dict) or type(value.get("bits")) is not int or type(value.get("group_size")) is not int or
            value.get("mode", "affine") != "affine" or value["bits"] not in (2, 3, 4, 5, 6, 8) or
            value["group_size"] not in (32, 64, 128)):
        raise MTPCompatibilityError("The checkpoint declares an unsupported quantization for its MTP head.")
    return {"bits": value["bits"], "group_size": value["group_size"], "mode": "affine"}


def _sidecar_layout(header: dict[str, tuple[str, tuple[int, ...], tuple[int, int]]],
                    expected: dict[str, tuple[int, ...]],
                    quantization: dict[str, Any] | None) -> tuple[dict[str, tuple[int, ...]], frozenset[str]]:
    """Match the sidecar against the dense layout, admitting affine-quantized linear triples."""
    layout = dict(expected)
    quantized: set[str] = set()
    for prefix in _MTP_LINEARS:
        weight = prefix + ".weight"
        scales, biases = prefix + ".scales", prefix + ".biases"
        if scales not in header and biases not in header:
            continue
        if quantization is None or scales not in header or biases not in header:
            raise MTPCompatibilityError(f"The Qwen MTP tensor {prefix!r} is quantized without a declared quantization.")
        out_features, in_features = expected[weight]
        bits, group = quantization["bits"], quantization["group_size"]
        if in_features % group or (in_features * bits) % 32:
            raise MTPCompatibilityError(f"The Qwen MTP tensor {prefix!r} does not fit the declared quantization.")
        if header[weight][0] != "U32" or header[scales][0] == "U32" or header[biases][0] == "U32":
            raise MTPCompatibilityError(f"The Qwen MTP tensor {prefix!r} has the wrong quantized dtypes.")
        layout[weight] = (out_features, in_features * bits // 32)
        layout[scales] = (out_features, in_features // group)
        layout[biases] = (out_features, in_features // group)
        quantized.add(prefix.removeprefix("mtp."))
    for name, (dtype, _, _) in header.items():
        if dtype == "U32" and not any(name == prefix + ".weight" and prefix.removeprefix("mtp.") in quantized
                                      for prefix in _MTP_LINEARS):
            raise MTPCompatibilityError(f"The Qwen MTP tensor {name!r} has an unsupported dtype or byte length.")
    return layout, frozenset(quantized)


def _integer(config: dict[str, Any], key: str, *, minimum: int = 1) -> int:
    value = config.get(key)
    if type(value) is not int or value < minimum:
        raise MTPCompatibilityError(f"The Qwen MTP checkpoint has no valid {key}.")
    return value


def expected_qwen35_mtp_shapes(config: dict[str, Any]) -> dict[str, tuple[int, ...]]:
    """Expected dense Qwen3.5 MTP-1 tensor shapes, using MLX Linear weight order."""
    depth = _integer(config, "mtp_num_hidden_layers")
    if depth != SUPPORTED_MTP_DEPTH:
        raise MTPCompatibilityError("The native MTP drafter supports one Qwen MTP layer in this release.")
    if config.get("num_experts", 0) != 0:
        raise MTPCompatibilityError("Qwen3.5 MoE MTP training is not supported by this worker.")
    hidden = _integer(config, "hidden_size")
    intermediate = _integer(config, "intermediate_size")
    vocabulary = _integer(config, "vocab_size")
    heads = _integer(config, "num_attention_heads")
    kv_heads = _integer(config, "num_key_value_heads")
    head_dim = config.get("head_dim", hidden // heads)
    if type(head_dim) is not int or head_dim <= 0 or hidden % heads:
        raise MTPCompatibilityError("The Qwen MTP attention dimensions are inconsistent.")

    shapes: dict[str, tuple[int, ...]] = {
        "mtp.fc.weight": (hidden, hidden * 2),
        "mtp.norm.weight": (hidden,),
        "mtp.pre_fc_norm_embedding.weight": (hidden,),
        "mtp.pre_fc_norm_hidden.weight": (hidden,),
        "mtp.layers.0.input_layernorm.weight": (hidden,),
        "mtp.layers.0.post_attention_layernorm.weight": (hidden,),
        "mtp.layers.0.self_attn.q_proj.weight": (heads * head_dim * 2, hidden),
        "mtp.layers.0.self_attn.k_proj.weight": (kv_heads * head_dim, hidden),
        "mtp.layers.0.self_attn.v_proj.weight": (kv_heads * head_dim, hidden),
        "mtp.layers.0.self_attn.o_proj.weight": (hidden, heads * head_dim),
        "mtp.layers.0.self_attn.q_norm.weight": (head_dim,),
        "mtp.layers.0.self_attn.k_norm.weight": (head_dim,),
        "mtp.layers.0.mlp.gate_proj.weight": (intermediate, hidden),
        "mtp.layers.0.mlp.up_proj.weight": (intermediate, hidden),
        "mtp.layers.0.mlp.down_proj.weight": (hidden, intermediate),
    }
    if config.get("mtp_use_dedicated_embeddings", False):
        shapes["mtp.embed_tokens.weight"] = (vocabulary, hidden)
    return shapes


def _hash_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    before = path.lstat()
    if stat.S_ISLNK(before.st_mode) or not stat.S_ISREG(before.st_mode):
        raise MTPCompatibilityError(f"{path.name} must be a regular file.")
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(descriptor, "rb") as handle:
        opened = os.fstat(handle.fileno())
        if (not stat.S_ISREG(opened.st_mode) or
                (before.st_dev, before.st_ino, before.st_size) !=
                (opened.st_dev, opened.st_ino, opened.st_size)):
            raise MTPCompatibilityError(f"{path.name} must be a regular file.")
        while chunk := handle.read(_HASH_CHUNK_BYTES):
            digest.update(chunk)
            size += len(chunk)
    after = path.lstat()
    if (stat.S_ISLNK(after.st_mode) or not stat.S_ISREG(after.st_mode) or
            (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) !=
            (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) or size != before.st_size):
        raise MTPCompatibilityError(f"{path.name} changed while it was being checked.")
    return digest.hexdigest(), size


def _checkpoint_files(directory: Path) -> list[Path]:
    paths: list[Path] = []
    for entry in directory.iterdir():
        # Match LocalMLXModel.artifacts exactly. The native selection identity covers every
        # direct JSON, Jinja template and safetensors artifact, including tokenizer additions
        # and model indexes which the trainer does not otherwise interpret.
        if entry.suffix in {".safetensors", ".json", ".jinja"}:
            try:
                info = entry.lstat()
            except OSError as error:
                raise MTPCompatibilityError(f"Checkpoint file {entry.name!r} could not be inspected.") from error
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
                raise MTPCompatibilityError(f"Checkpoint file {entry.name!r} must be a regular file.")
            if entry.suffix != ".safetensors" and info.st_size > 128 * 1024 * 1024:
                raise MTPCompatibilityError(f"Checkpoint metadata file {entry.name!r} exceeds the native size limit.")
            paths.append(entry)
    if len(paths) > 512:
        raise MTPCompatibilityError("The local Qwen checkpoint has too many model artifacts.")
    if not any(path.name.endswith(".safetensors") and path.name != SIDECAR_NAME for path in paths):
        raise MTPCompatibilityError("The local Qwen checkpoint has no target-model safetensors weights.")
    return sorted(paths, key=lambda path: path.name)


def _inventory(directory: Path, paths: list[Path]) -> tuple[tuple[dict[str, Any], ...], str, str]:
    manifest: list[dict[str, Any]] = []
    checkpoint = hashlib.sha256()
    tokenizer = hashlib.sha256()
    for path in paths:
        try:
            before = path.lstat()
        except OSError as error:
            raise MTPCompatibilityError(f"Checkpoint file {path.name!r} changed during inspection.") from error
        if stat.S_ISLNK(before.st_mode) or not stat.S_ISREG(before.st_mode):
            raise MTPCompatibilityError(f"Checkpoint file {path.name!r} must be a regular file.")
        # This framing is deliberately the same as LocalMLXModel.inspect: UTF-8 filename,
        # NUL, decimal byte size, NUL, then the exact file contents in lexical filename order.
        # That makes the saved source digest directly comparable to the runtime selection ID.
        identity_header = path.name.encode("utf-8") + b"\0" + str(before.st_size).encode("ascii") + b"\0"
        checkpoint.update(identity_header)
        tokenizer_file = path.name in _TOKENIZER_FILES
        if tokenizer_file:
            tokenizer.update(identity_header)
        digest = hashlib.sha256()
        byte_length = 0
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as handle:
            opened = os.fstat(handle.fileno())
            if (not stat.S_ISREG(opened.st_mode) or
                    (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) !=
                    (opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns)):
                raise MTPCompatibilityError(f"Checkpoint file {path.name!r} changed during inspection.")
            while chunk := handle.read(_HASH_CHUNK_BYTES):
                checkpoint.update(chunk)
                digest.update(chunk)
                if tokenizer_file:
                    tokenizer.update(chunk)
                byte_length += len(chunk)
        after = path.lstat()
        if (stat.S_ISLNK(after.st_mode) or not stat.S_ISREG(after.st_mode) or
                (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) !=
                (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) or
                byte_length != before.st_size):
            raise MTPCompatibilityError(f"Checkpoint file {path.name!r} changed during inspection.")
        relative = path.relative_to(directory).as_posix()
        entry = {"path": relative, "bytes": byte_length, "sha256": digest.hexdigest()}
        manifest.append(entry)
    return tuple(manifest), checkpoint.hexdigest(), tokenizer.hexdigest()


def inspect_qwen35_mtp_checkpoint(model_directory: str | os.PathLike[str]) -> CheckpointContract:
    """Validate a local dense Qwen3.5 MTP-1 checkpoint before MLX loads it."""
    directory = Path(model_directory).expanduser()
    try:
        if not directory.is_dir() or directory.is_symlink():
            raise MTPCompatibilityError("Select a local Qwen checkpoint folder.")
        root = _read_bounded_json(directory / "config.json")
        config = _text_config(root)
        if "tokenizer_config.json" not in {path.name for path in _checkpoint_files(directory)}:
            raise MTPCompatibilityError("The local Qwen checkpoint is missing tokenizer_config.json.")
        depth = _integer(config, "mtp_num_hidden_layers")
        if depth != SUPPORTED_MTP_DEPTH:
            raise MTPCompatibilityError("The native MTP drafter supports one Qwen MTP layer in this release.")
        dedicated_embeddings = config.get("mtp_use_dedicated_embeddings", False)
        if type(dedicated_embeddings) is not bool:
            raise MTPCompatibilityError("The Qwen MTP dedicated-embedding flag must be boolean.")
        quantization = _quantization(root)
        sidecar = directory / SIDECAR_NAME
        header = read_safetensors_header(sidecar)
        expected, quantized = _sidecar_layout(header, expected_qwen35_mtp_shapes(config), quantization)
        lora_targets = MTP_LORA_TARGETS - quantized
        if not lora_targets:
            raise MTPCompatibilityError("Every MTP head linear is quantized; no dense module is left to adapt.")
        actual_names = set(header)
        expected_names = set(expected)
        if actual_names != expected_names:
            missing = sorted(expected_names - actual_names)
            extra = sorted(actual_names - expected_names)
            raise MTPCompatibilityError(
                f"The Qwen MTP sidecar is incomplete or has unsupported tensors (missing {len(missing)}, extra {len(extra)})."
            )
        wrong_shapes = [name for name in sorted(expected) if header[name][1] != expected[name]]
        if wrong_shapes:
            raise MTPCompatibilityError(f"The Qwen MTP tensor {wrong_shapes[0]!r} has the wrong shape.")
        paths = _checkpoint_files(directory)
        if not any(path.name in {"tokenizer.json", "vocab.json", "vocab.txt", "spiece.model", "sentencepiece.bpe.model"} for path in paths):
            raise MTPCompatibilityError("The local Qwen checkpoint is missing its tokenizer vocabulary.")
        inventory, checkpoint_digest, tokenizer_digest = _inventory(directory, paths)
        return CheckpointContract(
            model_type=SUPPORTED_MODEL_TYPE,
            mtp_depth=depth,
            dedicated_embeddings=dedicated_embeddings,
            config=config,
            sidecar=sidecar,
            tensor_shapes=expected,
            checkpoint_sha256=checkpoint_digest,
            tokenizer_sha256=tokenizer_digest,
            manifest=inventory,
            quantized_linears=quantized,
            quantization=quantization if quantized else None,
            lora_targets=frozenset(lora_targets),
        )
    except MTPCompatibilityError:
        raise
    except (OSError, ValueError, TypeError, OverflowError) as error:
        raise MTPCompatibilityError("The selected folder is not a complete supported Qwen MTP checkpoint.") from error


def validate_resume_contract(saved: dict[str, Any], current: CheckpointContract, data_sha256: str) -> None:
    """Refuse a checkpoint resumed against a changed model or dataset."""
    required = {
        "format": FORMAT,
        "version": FORMAT_VERSION,
        "modelType": current.model_type,
        "mtpDepth": current.mtp_depth,
        "baseCheckpointSHA256": current.checkpoint_sha256,
        "tokenizerSHA256": current.tokenizer_sha256,
        "datasetSHA256": data_sha256,
    }
    if any(saved.get(key) != value for key, value in required.items()):
        raise MTPCompatibilityError("The MTP adapter checkpoint belongs to a different model, tokenizer or dataset.")


def verify_resume_adapter(directory: str | os.PathLike[str], checkpoint_file: str,
                          current: CheckpointContract, data_sha256: str) -> dict[str, Any]:
    """Validate manifest, checkpoint path and bytes before loading resumed weights."""
    folder = Path(directory)
    if Path(checkpoint_file).name != checkpoint_file or not checkpoint_file.endswith("_mtp-adapters.safetensors"):
        raise MTPCompatibilityError("The MTP resume checkpoint name is invalid.")
    manifest = _read_bounded_json(folder / MANIFEST_NAME)
    validate_resume_contract(manifest, current, data_sha256)
    if manifest.get("checkpointFile") != checkpoint_file:
        raise MTPCompatibilityError("The MTP resume checkpoint does not match the saved manifest.")
    checkpoint_path = folder / checkpoint_file
    digest, byte_length = _hash_file(checkpoint_path)
    if digest != manifest.get("checkpointFileSHA256") or byte_length != manifest.get("checkpointFileBytes"):
        raise MTPCompatibilityError("The MTP resume checkpoint changed after it was saved.")
    return manifest


def _expected_module_shapes(contract: CheckpointContract) -> dict[str, tuple[int, ...]]:
    return {name.removeprefix("mtp."): shape for name, shape in contract.tensor_shapes.items()}


def _qwen_text_parts(target: Any) -> tuple[Any, Any, Any]:
    language_model = getattr(target, "language_model", target)
    backbone = getattr(language_model, "model", None)
    embedding = getattr(backbone, "embed_tokens", None)
    if backbone is None or embedding is None:
        raise MTPCompatibilityError("The loaded target does not expose the Qwen3.5 text backbone and token embedding.")
    lm_head = getattr(language_model, "lm_head", None)
    if lm_head is None and not getattr(getattr(language_model, "args", None), "tie_word_embeddings", False):
        raise MTPCompatibilityError("The loaded target does not expose its Qwen3.5 output head.")
    return language_model, backbone, embedding


def build_training_model(target: Any, contract: CheckpointContract, rank: int, scale: float, dropout: float) -> Any:
    """Load the isolated MTP sidecar and attach trainable LoRA only within that head."""
    import mlx.core as mx
    import mlx.nn as nn
    from mlx.utils import tree_unflatten
    from mlx_lm.models import qwen3_5
    from mlx_lm.tuner.lora import LoRALinear

    if target.__class__.__module__ != "mlx_lm.models.qwen3_5":
        raise MTPCompatibilityError("The loaded target is not mlx-lm's Qwen3.5 text model.")
    language_model, backbone, _ = _qwen_text_parts(target)
    text_config = dict(contract.config)
    text_config["num_hidden_layers"] = contract.mtp_depth
    text_config["full_attention_interval"] = 1
    args = qwen3_5.TextModelArgs.from_dict(text_config)

    class Qwen35MTP(nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.fc = nn.Linear(args.hidden_size * 2, args.hidden_size, bias=False)
            self.layers = [qwen3_5.DecoderLayer(args, index) for index in range(contract.mtp_depth)]
            self.norm = nn.RMSNorm(args.hidden_size, eps=args.rms_norm_eps)
            self.pre_fc_norm_embedding = nn.RMSNorm(args.hidden_size, eps=args.rms_norm_eps)
            self.pre_fc_norm_hidden = nn.RMSNorm(args.hidden_size, eps=args.rms_norm_eps)
            self.embed_tokens = (
                nn.Embedding(args.vocab_size, args.hidden_size)
                if contract.dedicated_embeddings else None
            )

        def __call__(self, input_embeddings: Any, previous_hidden: Any) -> Any:
            hidden = mx.concatenate((
                self.pre_fc_norm_embedding(input_embeddings),
                self.pre_fc_norm_hidden(previous_hidden),
            ), axis=-1)
            hidden = self.fc(hidden)
            mask = qwen3_5.create_attention_mask(hidden, None)
            for layer in self.layers:
                hidden = layer(hidden, mask=mask, cache=None)
            return self.norm(hidden)

    class MTPTrainingModel(nn.Module):
        def __init__(self, mtp_module: Any) -> None:
            super().__init__()
            self.target = target
            self.mtp = mtp_module

        @property
        def layers(self) -> list[Any]:
            return self.mtp.layers

        def train(self, mode: bool = True) -> Any:
            super().train(mode)
            self.target.eval()
            return self

    mtp = Qwen35MTP()
    if contract.quantized_linears:
        quantization = contract.quantization or {}
        nn.quantize(
            mtp,
            group_size=int(quantization["group_size"]),
            bits=int(quantization["bits"]),
            mode=str(quantization.get("mode", "affine")),
            class_predicate=lambda path, module: path in contract.quantized_linears and isinstance(module, nn.Linear),
        )
    try:
        sidecar = mx.load(str(contract.sidecar))
        actual = {key: tuple(value.shape) for key, value in sidecar.items()}
        expected = contract.tensor_shapes
        if set(actual) != set(expected):
            raise MTPCompatibilityError("The loaded MTP sidecar tensors changed after preflight.")
        if any(actual[key] != expected[key] for key in expected):
            raise MTPCompatibilityError("An MTP sidecar tensor changed shape after preflight.")
        weights = [(key.removeprefix("mtp."), value) for key, value in sidecar.items()]
        mtp.load_weights(weights, strict=True)
    except MTPCompatibilityError:
        raise
    except Exception as error:
        raise MTPCompatibilityError("The Qwen MTP sidecar could not be loaded by the pinned MLX runtime.") from error

    model = MTPTrainingModel(mtp)
    model.target.freeze()
    model.target.eval()
    model.mtp.freeze()
    replacements = []
    for name, module in model.mtp.named_modules():
        if name in contract.lora_targets and isinstance(module, nn.Linear) and not isinstance(module, nn.QuantizedLinear):
            replacements.append((name, LoRALinear.from_base(module, r=rank, scale=scale, dropout=dropout)))
    if set(name for name, _ in replacements) != contract.lora_targets:
        raise MTPCompatibilityError("The pinned Qwen MTP modules do not match the adapter target contract.")
    model.mtp.update_modules(tree_unflatten(replacements))
    from mlx.utils import tree_flatten

    trainable = dict(tree_flatten(model.trainable_parameters()))
    if not trainable or any(not name.startswith("mtp.") or name.rsplit(".", 1)[-1] not in {"lora_a", "lora_b"} for name in trainable):
        raise MTPCompatibilityError("The MTP trainer exposed parameters outside the isolated MTP LoRA target set.")
    return model


def mtp_training_loss(model: Any, token_array: Any, lengths: Any) -> tuple[Any, Any]:
    """Causal MTP-1 objective: token at j is predicted from target h[j-2] and embedding[j-1]."""
    import mlx.core as mx
    import mlx.nn as nn

    if token_array.shape[1] < 3:
        raise MTPCompatibilityError("MTP training needs at least three tokens per sequence.")
    # The text backbone returns the post-final-norm hidden state the paired head was trained on.
    _, backbone, target_embedding = _qwen_text_parts(model.target)
    previous_hidden = mx.stop_gradient(backbone(token_array[:, :-2]))
    input_embedding = model.mtp.embed_tokens if model.mtp.embed_tokens is not None else target_embedding
    embedded = input_embedding(token_array[:, 1:-1])
    mtp_hidden = model.mtp(embedded, previous_hidden)
    language_model = getattr(model.target, "language_model", model.target)
    lm_head = getattr(language_model, "lm_head", None)
    logits = lm_head(mtp_hidden) if lm_head is not None else target_embedding.as_linear(mtp_hidden)
    targets = token_array[:, 2:]
    losses = nn.losses.cross_entropy(logits.astype(mx.float32), targets)
    positions = mx.arange(2, token_array.shape[1])
    prompt_offsets = lengths[:, 0:1]
    sequence_lengths = lengths[:, 1:2]
    mask = (positions[None, :] >= prompt_offsets) & (positions[None, :] < sequence_lengths)
    token_count = mask.sum()
    # The trainer compiles this loss, so it cannot read values back; a batch with no unmasked
    # target token contributes a zero loss instead of dividing by zero.
    return (losses * mask).sum().astype(mx.float32) / mx.maximum(token_count, 1), token_count


def train_qwen35_mtp(args: Any, target: Any, train_set: Any, valid_set: Any,
                     callback_factory: Callable[[Any], Any],
                     contract: CheckpointContract, dataset_sha256: str, base_model: str,
                     hyperparameters: dict[str, Any]) -> Any:
    """Run supervised MTP-1 adapter training with mlx-lm's public local trainer."""
    import mlx.core as mx
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten
    from mlx_lm.tuner.datasets import CacheDataset
    from mlx_lm.tuner.trainer import TrainingArgs, iterate_batches, train

    model = build_training_model(
        target,
        contract,
        rank=int(args.lora_parameters["rank"]),
        scale=float(args.lora_parameters["scale"]),
        dropout=float(args.lora_parameters["dropout"]),
    )
    output = Path(args.adapter_path)
    output.mkdir(parents=True, exist_ok=True, mode=0o700)
    if args.resume_adapter_file:
        checkpoint_path = Path(args.resume_adapter_file)
        verify_resume_adapter(output, checkpoint_path.name, contract, dataset_sha256)
        arrays = mx.load(str(checkpoint_path))
        expected = dict(tree_flatten(model.trainable_parameters()))
        if set(arrays) != set(expected) or any(tuple(arrays[name].shape) != tuple(expected[name].shape) for name in expected):
            raise MTPCompatibilityError("The MTP resume adapter tensors do not fit this Qwen MTP head.")
        model.load_weights(list(arrays.items()), strict=False)
    model.eval()
    configuration = json.dumps({
        "format": FORMAT,
        "version": FORMAT_VERSION,
        "fineTuneType": "mtp-lora",
        "numLayers": contract.mtp_depth,
        "loraParameters": args.lora_parameters,
        "targetModules": sorted(contract.lora_targets),
    }, indent=2, sort_keys=True) + "\n"
    configuration_path = output / "mtp_adapter_config.json"
    temporary_configuration = output / ".partial-mtp_adapter_config.json"
    temporary_configuration.write_text(configuration, encoding="utf-8")
    os.chmod(temporary_configuration, 0o600)
    os.replace(temporary_configuration, configuration_path)
    settings = TrainingArgs(
        batch_size=int(args.batch_size),
        iters=int(args.iters),
        val_batches=int(args.val_batches),
        steps_per_report=int(args.steps_per_report),
        steps_per_eval=int(args.steps_per_eval),
        # Orvlet's supervised callback writes atomic named checkpoints and manifests.
        steps_per_save=10**12,
        adapter_file=str(output / WEIGHTS_NAME),
        max_seq_length=int(args.max_seq_length),
        grad_checkpoint=bool(args.grad_checkpoint),
        grad_accumulation_steps=int(args.grad_accumulation_steps),
    )
    train(
        model=model,
        optimizer=optim.Adam(learning_rate=float(args.learning_rate)),
        train_dataset=CacheDataset(train_set),
        val_dataset=CacheDataset(valid_set) if valid_set else None,
        args=settings,
        loss=mtp_training_loss,
        iterate_batches=iterate_batches,
        training_callback=callback_factory(model),
    )
    return model


def save_mtp_adapter(model: Any, directory: str | os.PathLike[str], iteration: int,
                     contract: CheckpointContract, dataset_sha256: str, base_model: str,
                     hyperparameters: dict[str, Any], *, keep_checkpoint: bool = True) -> str:
    """Atomically persist only MTP LoRA tensors and their exact compatibility manifest."""
    import mlx.core as mx
    from mlx.utils import tree_flatten

    folder = Path(directory)
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    weights = dict(tree_flatten(model.trainable_parameters()))
    if not weights or any(not name.startswith("mtp.") for name in weights):
        raise MTPCompatibilityError("Refusing to save an adapter that contains non-MTP parameters.")
    final_name = WEIGHTS_NAME
    checkpoint_name = f"{iteration:07d}_mtp-adapters.safetensors"
    destinations = [folder / final_name]
    if keep_checkpoint:
        destinations.append(folder / checkpoint_name)
    checkpoint_sha256 = ""
    checkpoint_bytes = 0
    for destination in destinations:
        temporary = folder / f".partial-{destination.name}"
        mx.save_safetensors(str(temporary), weights)
        os.chmod(temporary, 0o600)
        os.replace(temporary, destination)
    weights_sha256, weights_bytes = _hash_file(folder / final_name)
    if keep_checkpoint:
        checkpoint_sha256, checkpoint_bytes = _hash_file(folder / checkpoint_name)
    from importlib.metadata import PackageNotFoundError, version

    def package_version(name: str) -> str | None:
        try:
            return version(name)
        except PackageNotFoundError:
            return None

    manifest = {
        "format": FORMAT,
        "version": FORMAT_VERSION,
        "baseModel": base_model,
        "modelType": contract.model_type,
        "mtpDepth": contract.mtp_depth,
        "dedicatedEmbeddings": contract.dedicated_embeddings,
        "baseCheckpointSHA256": contract.checkpoint_sha256,
        "tokenizerSHA256": contract.tokenizer_sha256,
        "datasetSHA256": dataset_sha256,
        "checkpointFiles": list(contract.manifest),
        "weightsFile": final_name,
        "weightsSHA256": weights_sha256,
        "weightsBytes": weights_bytes,
        "checkpointFile": checkpoint_name if keep_checkpoint else None,
        "checkpointFileSHA256": checkpoint_sha256 if keep_checkpoint else None,
        "checkpointFileBytes": checkpoint_bytes if keep_checkpoint else None,
        "checkpointIteration": iteration,
        "fineTuneType": "mtp-lora",
        "runtime": {
            "python": sys.version.split()[0],
            "mlx": package_version("mlx"),
            "mlxLm": package_version("mlx-lm"),
        },
        "rank": int(hyperparameters["rank"]),
        "scale": float(hyperparameters["scale"]),
        "targets": sorted({name.rsplit(".", 1)[0] for name in weights if name.endswith(".lora_a")}),
        "hyperparameters": hyperparameters,
    }
    manifest_path = folder / MANIFEST_NAME
    temporary_manifest = folder / f".partial-{MANIFEST_NAME}"
    temporary_manifest.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.chmod(temporary_manifest, 0o600)
    os.replace(temporary_manifest, manifest_path)
    return checkpoint_name if keep_checkpoint else final_name


def dataset_sha256(data_directory: str | os.PathLike[str]) -> str:
    """Digest of the prepared local split files, framed like the checkpoint identity."""
    directory = Path(data_directory)
    digest = hashlib.sha256()
    names = [name for name in ("train.jsonl", "valid.jsonl", "test.jsonl") if (directory / name).exists()]
    if "train.jsonl" not in names:
        raise MTPCompatibilityError("The MTP training data folder has no train.jsonl.")
    for name in names:
        file_digest, size = _hash_file(directory / name)
        digest.update(name.encode("utf-8") + b"\0" + str(size).encode("ascii") + b"\0" + file_digest.encode("ascii"))
    return digest.hexdigest()


def run_mtp_training(job: dict[str, Any], emit: Callable[..., None], control: Any) -> int:
    """Supervised MTP-1 adapter training job (``orvlet_train.py mtp-train <job.json>``).

    The job names a local Qwen3.5 checkpoint with its own MTP sidecar, a local data folder in the
    Train dataset layout and an output folder. Only LoRA on the head's dense linears trains; the
    trunk, shared embedding, output head, norms and any quantized head linears stay frozen.
    """
    total = int(job["iterations"])
    # A resumed job (row 523, Main's Resume) continues from a saved checkpoint for the remaining
    # iterations with a fresh optimizer; reported iterations stay on the job's own scale.
    start_iteration = int(job.get("startIteration", 0))
    if start_iteration < 0 or start_iteration >= total or (start_iteration > 0) != bool(job.get("resumeAdapterFile")):
        raise MTPCompatibilityError("An MTP resume needs a saved checkpoint before the last iteration.")
    import types

    import mlx.core as mx
    from mlx_lm.tuner.callbacks import TrainingCallback
    from mlx_lm.tuner.datasets import load_local_dataset
    from mlx_lm.utils import load

    contract = inspect_qwen35_mtp_checkpoint(job["modelPath"])
    data_digest = dataset_sha256(job["dataDirectory"])
    hp = dict(job["hyperparameters"])
    save_every = max(1, int(job.get("saveEvery", 100)))
    output = Path(job["adapterDirectory"])
    base_model = str(job["baseModel"])
    hyperparameters = {
        "rank": int(hp["rank"]),
        "scale": float(hp["scale"]),
        "dropout": float(hp.get("dropout", 0.0)),
        "learningRate": float(hp["learningRate"]),
        "batchSize": int(hp["batchSize"]),
        "maxSequenceLength": int(hp["maxSequenceLength"]),
        "iterations": total,
        "seed": int(hp.get("seed", 0)),
        "maskPrompt": bool(hp.get("maskPrompt", True)),
    }
    args = types.SimpleNamespace(
        data=job["dataDirectory"], train=True, test=False, hf_dataset=False,
        mask_prompt=hyperparameters["maskPrompt"], batch_size=hyperparameters["batchSize"], iters=total - start_iteration,
        val_batches=int(hp.get("validationBatches", -1)), steps_per_report=1,
        steps_per_eval=max(1, int(hp.get("stepsPerEval", 200))), adapter_path=str(output),
        max_seq_length=hyperparameters["maxSequenceLength"], grad_checkpoint=False, grad_accumulation_steps=1,
        learning_rate=hyperparameters["learningRate"], resume_adapter_file=job.get("resumeAdapterFile"),
        lora_parameters={"rank": hyperparameters["rank"], "scale": hyperparameters["scale"],
                         "dropout": hyperparameters["dropout"]},
    )
    mx.random.seed(hyperparameters["seed"])
    target, tokenizer = load(job["modelPath"], tokenizer_config={"trust_remote_code": False})
    train_set, valid_set, _ = load_local_dataset(Path(args.data), tokenizer, args)
    if len(valid_set) < args.batch_size:
        valid_set = []
    emit("dataset", trainExamples=len(train_set), validExamples=len(valid_set))
    started = time.monotonic()
    state: dict[str, Any] = {"last": None, "model": None}

    class Interrupted(Exception):
        def __init__(self, kind: str, iteration: int) -> None:
            super().__init__(kind)
            self.kind, self.iteration = kind, iteration

    def checkpoint(iteration: int) -> None:
        name = save_mtp_adapter(state["model"], output, iteration, contract, data_digest, base_model, hyperparameters)
        emit("checkpoint", iteration=iteration, file=name)

    class Reporter(TrainingCallback):
        def on_train_loss_report(self, info: dict[str, Any]) -> None:
            iteration = start_iteration + int(info["iteration"])
            loss = float(info["train_loss"])
            state["last"] = loss
            emit("progress", iteration=iteration, iterations=total, trainLoss=loss,
                 learningRate=float(info["learning_rate"]), tokensPerSecond=float(info["tokens_per_second"]),
                 peakMemoryBytes=int(float(info["peak_memory"]) * 1e9),
                 elapsedSeconds=round(time.monotonic() - started, 3))
            if iteration % save_every == 0 and iteration < total:
                checkpoint(iteration)
            request = getattr(control, "request", None)
            if request is not None:
                checkpoint(iteration)
                raise Interrupted(request, iteration)

        def on_val_loss_report(self, info: dict[str, Any]) -> None:
            emit("validation", iteration=start_iteration + int(info["iteration"]), validLoss=float(info["val_loss"]))

    def callback_factory(model: Any) -> Any:
        from mlx.utils import tree_flatten

        state["model"] = model
        trainable = sum(value.size for _, value in tree_flatten(model.trainable_parameters()))
        emit("started", pid=os.getpid(), iterations=total, startIteration=start_iteration, trainableParameters=int(trainable),
             loraTargets=sorted(contract.lora_targets), frozenQuantizedLinears=sorted(contract.quantized_linears))
        return Reporter()

    try:
        train_qwen35_mtp(args, target, train_set, valid_set, callback_factory, contract, data_digest, base_model,
                         hyperparameters)
    except Interrupted as stop:
        emit("paused" if stop.kind == "pause" else "stopped", iteration=stop.iteration)
        return 0
    final = save_mtp_adapter(state["model"], output, total, contract, data_digest, base_model, hyperparameters,
                             keep_checkpoint=False)
    emit("completed", iteration=total, file=final, finalTrainLoss=state["last"],
         peakMemoryBytes=int(mx.get_peak_memory()), elapsedSeconds=round(time.monotonic() - started, 3))
    return 0
