#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Streaming layer-by-layer CRANE (arXiv:2605.14084) Nullspace Reasoning Merge worker.

Reads matching safetensors checkpoints one tensor at a time, applies:
  1. Delta extraction (W_Thinking - W_Instruct) for 2-D float weights (preserving 1-D norms & embeddings verbatim)
  2. Magnitude denoising threshold (magnitudePercentile)
  3. Conservative Taylor Gate (taylorThreshold)
  4. Graduated Sigmoidal Nullspace Projection onto the orthogonal complement of format-critical singular vectors
  5. Atomic safetensors streaming write (temporary file + fsync + os.replace)

Strictly offline: strips proxy variables and NODE_OPTIONS, and blocks non-loopback sockets & DNS via sys.addaudithook.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import ipaddress
import json
import os
import re
import resource
import socket
import struct
import sys
import tempfile
from pathlib import Path
from typing import Any

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"
for _proxy_key in (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "NODE_OPTIONS",
):
    os.environ.pop(_proxy_key, None)


def _is_loopback_host(host: object) -> bool:
    if not isinstance(host, str) or not host:
        return False
    cleaned = host.strip().lower().split("%", 1)[0]
    if cleaned in ("localhost", "localhost.localdomain"):
        return True
    try:
        addr = ipaddress.ip_address(cleaned)
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
            return addr.ipv4_mapped.is_loopback
        return addr.is_loopback
    except ValueError:
        return False


def _is_local_socket_address(address: object, family: int = socket.AF_UNSPEC) -> bool:
    if family == getattr(socket, "AF_UNIX", -1) or isinstance(address, (str, bytes)):
        return True
    if not isinstance(address, tuple) or not address:
        return False
    return _is_loopback_host(address[0])


def install_offline_guard() -> None:
    """Install sys.addaudithook and socket.connect guards refusing non-loopback network egress."""

    def _audit(event: str, args: tuple[Any, ...]) -> None:
        if event == "socket.connect":
            sock = args[0] if len(args) > 0 else None
            addr = args[1] if len(args) > 1 else None
            if sock is not None and getattr(sock, "family", None) == getattr(socket, "AF_UNIX", -1):
                return
            if not _is_local_socket_address(addr):
                raise PermissionError("network-refused: CRANE merge worker cannot open outbound sockets.")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError("network-refused: CRANE merge worker cannot resolve non-loopback hosts.")
        elif event in ("urllib.Request", "http.client.connect"):
            raise PermissionError(f"network-refused: CRANE merge worker blocked audit event {event}.")

    if not getattr(install_offline_guard, "_installed", False):
        sys.addaudithook(_audit)
        orig_connect = socket.socket.connect
        orig_connect_ex = socket.socket.connect_ex

        def _guarded_connect(self: socket.socket, address: Any) -> Any:
            if not _is_local_socket_address(address, self.family):
                raise PermissionError("network-refused: CRANE merge worker cannot open outbound sockets.")
            return orig_connect(self, address)

        def _guarded_connect_ex(self: socket.socket, address: Any) -> int:
            if not _is_local_socket_address(address, self.family):
                raise PermissionError("network-refused: CRANE merge worker cannot open outbound sockets.")
            return orig_connect_ex(self, address)

        socket.socket.connect = _guarded_connect  # type: ignore[method-assign]
        socket.socket.connect_ex = _guarded_connect_ex  # type: ignore[method-assign]
        install_offline_guard._installed = True  # type: ignore[attr-defined]


install_offline_guard()

with contextlib.redirect_stdout(sys.stderr):
    import numpy as np

MAX_HEADER_BYTES = 32 * 1024 * 1024
STREAM_BLOCK_BYTES = 4 * 1024 * 1024
DTYPE_ITEMSIZE = {
    "F64": 8,
    "F32": 4,
    "F16": 2,
    "BF16": 2,
    "I64": 8,
    "I32": 4,
    "I16": 2,
    "U8": 1,
}
FLOAT_DTYPES = ("F32", "F64", "F16", "BF16")
DEFAULT_EMBEDDING_PATTERN = re.compile(
    r"(?:^|\.)(?:embed_tokens|tok_embeddings|word_embeddings|token_embd|wte|wpe|embed_positions|shared)(?:\.|$)",
    re.IGNORECASE,
)


class CraneMergeError(ValueError):
    """Raised when CRANE merge inputs fail validation or symlink/format checks."""


def _peak_rss_bytes() -> int:
    rss = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    return rss if sys.platform == "darwin" else rss * 1024


def _open_nofollow_ro(path: Path, label: str) -> int:
    if path.is_symlink():
        raise CraneMergeError(f"symlink-refused: {label} cannot be a symlink ({path}).")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except OSError as exc:
        raise CraneMergeError(f"Cannot open {label} without following symlinks: {exc}") from exc
    st = os.fstat(fd)
    if not os.path.isfile(str(path)) or not (st.st_mode & 0o100000):
        os.close(fd)
        raise CraneMergeError(f"{label} must be a regular file.")
    return fd


def _bf16_to_f64(raw: bytes, shape: tuple[int, ...]) -> np.ndarray:
    u32 = np.frombuffer(raw, dtype=np.uint16).astype(np.uint32) << 16
    return u32.view(np.float32).astype(np.float64).reshape(shape)


def _f64_to_bf16_bytes(arr: np.ndarray) -> bytes:
    f32 = np.ascontiguousarray(arr, dtype=np.float32)
    bits = f32.view(np.uint32)
    rounding = 0x7FFF + ((bits >> 16) & 1)
    bf16 = ((bits + rounding) >> 16).astype(np.uint16)
    return bf16.tobytes()


def _decode_tensor(raw: bytes, dtype: str, shape: tuple[int, ...]) -> np.ndarray:
    if dtype == "BF16":
        return _bf16_to_f64(raw, shape)
    np_dtype = {"F32": np.float32, "F64": np.float64, "F16": np.float16}[dtype]
    return np.frombuffer(raw, dtype=np_dtype).astype(np.float64).reshape(shape)


def _encode_tensor(arr: np.ndarray, dtype: str) -> bytes:
    if dtype == "BF16":
        return _f64_to_bf16_bytes(arr)
    np_dtype = {"F32": np.float32, "F64": np.float64, "F16": np.float16}[dtype]
    return np.ascontiguousarray(arr, dtype=np_dtype).tobytes()


def _read_safetensors_header(path: Path, label: str) -> tuple[dict[str, str], dict[str, tuple[str, tuple[int, ...], tuple[int, int]]], int, int]:
    fd = _open_nofollow_ro(path, label)
    try:
        file_size = os.fstat(fd).st_size
        if file_size < 9:
            raise CraneMergeError(f"{label} is not a valid safetensors file.")
        with os.fdopen(fd, "rb", closefd=False) as handle:
            header_len = struct.unpack("<Q", handle.read(8))[0]
            if header_len <= 0 or header_len > MAX_HEADER_BYTES or 8 + header_len > file_size:
                raise CraneMergeError(f"{label} has an invalid safetensors header length.")
            try:
                raw_header = json.loads(handle.read(header_len).decode("utf-8"))
            except Exception as exc:
                raise CraneMergeError(f"{label} header is not valid UTF-8 JSON.") from exc
    finally:
        os.close(fd)

    if not isinstance(raw_header, dict):
        raise CraneMergeError(f"{label} safetensors header must be a JSON object.")
    metadata: dict[str, str] = {}
    raw_meta = raw_header.get("__metadata__")
    if isinstance(raw_meta, dict):
        for k, v in raw_meta.items():
            if isinstance(k, str) and isinstance(v, str):
                metadata[k] = v

    tensors: dict[str, tuple[str, tuple[int, ...], tuple[int, int]]] = {}
    data_start = 8 + header_len
    covered = 0
    ordered_entries: list[tuple[int, int, str]] = []
    for name, entry in raw_header.items():
        if name == "__metadata__":
            continue
        if not isinstance(entry, dict):
            raise CraneMergeError(f"Tensor {name} in {label} has an invalid descriptor.")
        dtype = entry.get("dtype")
        shape_raw = entry.get("shape")
        offsets = entry.get("data_offsets")
        if dtype not in DTYPE_ITEMSIZE:
            raise CraneMergeError(f"Unsupported safetensors dtype {dtype!r} for {name}.")
        if not isinstance(shape_raw, list) or len(shape_raw) == 0 or any(not isinstance(d, int) or isinstance(d, bool) or d < 0 for d in shape_raw):
            raise CraneMergeError(f"Invalid shape for tensor {name} in {label}.")
        if not isinstance(offsets, list) or len(offsets) != 2 or any(not isinstance(o, int) or isinstance(o, bool) or o < 0 for o in offsets):
            raise CraneMergeError(f"Invalid data_offsets for tensor {name} in {label}.")
        shape = tuple(int(d) for d in shape_raw)
        start, end = int(offsets[0]), int(offsets[1])
        expected = int(np.prod(shape, dtype=np.int64)) * DTYPE_ITEMSIZE[dtype]
        if end < start or end - start != expected or data_start + end > file_size:
            raise CraneMergeError(f"Tensor {name} in {label} has out-of-bounds or inconsistent data_offsets.")
        tensors[name] = (dtype, shape, (start, end))
        ordered_entries.append((start, end, name))

    ordered_entries.sort()
    cursor = 0
    for start, end, name in ordered_entries:
        if start != cursor:
            raise CraneMergeError(f"Tensor {name} in {label} is non-contiguous (expected offset {cursor}, found {start}).")
        cursor = end
    covered = cursor
    if data_start + covered != file_size:
        raise CraneMergeError(f"{label} safetensors byte length does not match its header.")
    return metadata, tensors, data_start, file_size


def _sha256_file_nofollow(path: Path, label: str) -> str:
    fd = _open_nofollow_ro(path, label)
    digest = hashlib.sha256()
    try:
        while True:
            chunk = os.read(fd, STREAM_BLOCK_BYTES)
            if not chunk:
                break
            digest.update(chunk)
    finally:
        os.close(fd)
    return digest.hexdigest()


def _orthonormal_basis_from_spec(
    spec: dict[str, Any],
    tensor_shape: tuple[int, int],
    default_top_k: int,
) -> tuple[np.ndarray, np.ndarray, str] | None:
    side = str(spec.get("side", "right")).lower()
    if side not in ("right", "left"):
        raise CraneMergeError(f"Unsupported basis side {side!r}; expected 'right' or 'left'.")
    expected_dim = tensor_shape[1] if side == "right" else tensor_shape[0]
    top_k = int(spec.get("topK", default_top_k))
    if top_k < 1:
        raise CraneMergeError("topK must be at least 1.")

    if "activations" in spec and spec["activations"] is not None:
        acts = np.asarray(spec["activations"], dtype=np.float64)
        if acts.ndim != 2 or acts.shape[1] != expected_dim or acts.shape[0] == 0:
            raise CraneMergeError(
                f"Calibration activations shape {acts.shape} incompatible with {side} dim {expected_dim}."
            )
        _, singular, vt = np.linalg.svd(acts, full_matrices=False)
        k_eff = min(top_k, vt.shape[0], expected_dim)
        basis = vt[:k_eff].T.copy()
        eigenvalues = (singular[:k_eff] ** 2) / max(1, acts.shape[0])
        return basis, eigenvalues, side

    basis_arr: np.ndarray | None = None
    if "basisVectors" in spec and spec["basisVectors"] is not None:
        vecs = np.asarray(spec["basisVectors"], dtype=np.float64)
        if vecs.ndim != 2 or vecs.shape[1] != expected_dim or vecs.shape[0] == 0:
            raise CraneMergeError(
                f"basisVectors shape {vecs.shape} incompatible with {side} dim {expected_dim}."
            )
        basis_arr = vecs.T
    elif "basisMatrix" in spec and spec["basisMatrix"] is not None:
        mat = np.asarray(spec["basisMatrix"], dtype=np.float64)
        if mat.ndim != 2 or mat.shape[0] != expected_dim or mat.shape[1] == 0:
            raise CraneMergeError(
                f"basisMatrix shape {mat.shape} incompatible with {side} dim {expected_dim}."
            )
        basis_arr = mat
    elif "basis" in spec and spec["basis"] is not None:
        mat = np.asarray(spec["basis"], dtype=np.float64)
        if mat.ndim != 2 or mat.shape[0] == 0 or mat.shape[1] == 0:
            raise CraneMergeError("Format basis must be a non-empty 2-D matrix.")
        if mat.shape[0] == expected_dim:
            basis_arr = mat
        elif mat.shape[1] == expected_dim:
            basis_arr = mat.T
        else:
            raise CraneMergeError(
                f"Format basis shape {mat.shape} does not match {side} dim {expected_dim}."
            )

    if basis_arr is None:
        return None

    k_eff = min(top_k, basis_arr.shape[1], expected_dim)
    if "eigenvalues" in spec and spec["eigenvalues"] is not None:
        lam = np.asarray(spec["eigenvalues"], dtype=np.float64).reshape(-1)
    elif "singularValues" in spec and spec["singularValues"] is not None:
        svals = np.asarray(spec["singularValues"], dtype=np.float64).reshape(-1)
        lam = svals ** 2
    else:
        lam = np.ones(basis_arr.shape[1], dtype=np.float64)

    if lam.size != basis_arr.shape[1]:
        raise CraneMergeError("eigenvalues/singularValues length must match number of basis vectors.")
    order = np.argsort(lam)[::-1][:k_eff]
    ordered_basis = basis_arr[:, order]
    lam = lam[order]
    # QR-orthonormalize columns so the nullspace projector is exact even on non-orthonormal inputs.
    q, r = np.linalg.qr(ordered_basis, mode="reduced")
    keep = np.abs(np.diag(r)) > 1e-12
    if not np.any(keep):
        return None
    return q[:, keep], np.maximum(lam[keep], 0.0), side


def compute_sigmoidal_damping(
    eigenvalues: np.ndarray,
    sigmoid_slope: float = 12.0,
    sigmoid_center: float = 0.01,
) -> np.ndarray:
    """Graduated sigmoidal damping coefficients alpha_i in (0, 1) for format singular values."""
    lam = np.asarray(eigenvalues, dtype=np.float64)
    if lam.size == 0:
        return lam
    max_lam = float(np.max(lam))
    if max_lam <= 0.0:
        return np.zeros_like(lam)
    rel = np.maximum(lam / max_lam, 0.0)
    center = max(float(sigmoid_center), 1e-12)
    logits = np.clip(float(sigmoid_slope) * np.log((rel + 1e-12) / center), -60.0, 60.0)
    return 1.0 / (1.0 + np.exp(-logits))


def crane_nullspace_edit_tensor(
    w_instruct: np.ndarray,
    w_thinking: np.ndarray,
    *,
    magnitude_percentile: float = 0.0,
    taylor_threshold: float = 0.0,
    taylor_safety_weight: float = 1.0,
    reasoning_grad: np.ndarray | None = None,
    format_grad: np.ndarray | None = None,
    basis: np.ndarray | None = None,
    eigenvalues: np.ndarray | None = None,
    basis_side: str = "right",
    sigmoid_slope: float = 12.0,
    sigmoid_center: float = 0.01,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Run the 4-stage CRANE nullspace edit on one 2-D float64 tensor pair."""
    if w_instruct.ndim != 2 or w_thinking.shape != w_instruct.shape:
        raise CraneMergeError("CRANE tensor editing requires matching 2-D tensors.")
    if not (0.0 <= magnitude_percentile < 100.0):
        raise CraneMergeError("magnitudePercentile must lie in [0, 100).")
    if taylor_threshold < 0.0:
        raise CraneMergeError("taylorThreshold must be non-negative.")

    w_inst = np.asarray(w_instruct, dtype=np.float64)
    w_think = np.asarray(w_thinking, dtype=np.float64)

    # 1. Task delta extraction
    delta = w_think - w_inst

    # 2. Magnitude denoising threshold
    if magnitude_percentile > 0.0:
        mag_thresh = float(np.quantile(np.abs(delta), magnitude_percentile / 100.0))
        delta_denoised = np.where(np.abs(delta) >= mag_thresh, delta, 0.0)
    else:
        delta_denoised = delta

    # 3. Conservative Taylor Gate
    if reasoning_grad is not None or format_grad is not None:
        rms = float(np.sqrt(np.mean(delta_denoised * delta_denoised))) + 1e-12
        if reasoning_grad is not None:
            rg = np.asarray(reasoning_grad, dtype=np.float64)
            if rg.shape != delta.shape:
                raise CraneMergeError("reasoningGrad shape mismatch.")
            reason_gain = -rg * delta_denoised
        else:
            reason_gain = np.abs(delta_denoised) / rms
        if format_grad is not None:
            fg = np.asarray(format_grad, dtype=np.float64)
            if fg.shape != delta.shape:
                raise CraneMergeError("formatGrad shape mismatch.")
            format_risk = np.abs(fg * delta_denoised)
        else:
            format_risk = np.zeros_like(delta_denoised)
        taylor_score = reason_gain - float(taylor_safety_weight) * format_risk
        delta_gated = np.where(taylor_score >= float(taylor_threshold), delta_denoised, 0.0)
    elif taylor_threshold > 0.0:
        rms = float(np.sqrt(np.mean(delta_denoised * delta_denoised))) + 1e-12
        saliency = np.abs(delta_denoised) / rms
        delta_gated = np.where(saliency >= float(taylor_threshold), delta_denoised, 0.0)
    else:
        delta_gated = delta_denoised

    # 4. Graduated Sigmoidal Nullspace Projection
    damping_stats: dict[str, float] | None = None
    residual_format_norm: float | None = None
    protected_rank = 0
    if basis is not None and basis.size > 0:
        b = np.asarray(basis, dtype=np.float64)
        lam = np.ones(b.shape[1], dtype=np.float64) if eigenvalues is None else np.asarray(eigenvalues, dtype=np.float64)
        alpha = compute_sigmoidal_damping(lam, sigmoid_slope=sigmoid_slope, sigmoid_center=sigmoid_center)
        protected_rank = int(b.shape[1])
        damping_stats = {
            "min": float(np.min(alpha)),
            "max": float(np.max(alpha)),
            "mean": float(np.mean(alpha)),
        }
        if basis_side == "right":
            proj = delta_gated @ b
            delta_proj = delta_gated - (proj * alpha[None, :]) @ b.T
            residual_format_norm = float(np.linalg.norm(delta_proj @ b))
        else:
            proj = b.T @ delta_gated
            delta_proj = delta_gated - b @ (alpha[:, None] * proj)
            residual_format_norm = float(np.linalg.norm(b.T @ delta_proj))
    else:
        delta_proj = delta_gated

    merged = w_inst + delta_proj
    retained_count = int(np.count_nonzero(delta_gated))
    total_count = int(delta.size)
    metrics = {
        "totalElements": total_count,
        "retainedGateElements": retained_count,
        "protectedRank": protected_rank,
        "basisSide": basis_side if basis is not None else None,
        "damping": damping_stats,
        "preCastResidualFormatNorm": residual_format_norm,
    }
    return merged, metrics


def _load_calibration(calibration_path: Path | None) -> dict[str, Any]:
    if calibration_path is None:
        return {}
    fd = _open_nofollow_ro(calibration_path, "calibrationPath")
    try:
        with os.fdopen(fd, "rb", closefd=False) as handle:
            raw = handle.read()
    finally:
        os.close(fd)
    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception as exc:
        raise CraneMergeError(f"Calibration file must be valid UTF-8 JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise CraneMergeError("Calibration payload must be a JSON object.")
    return data


def _resolve_tensor_calibration(
    name: str,
    shape: tuple[int, int],
    calibration: dict[str, Any],
    default_top_k: int,
) -> tuple[tuple[np.ndarray, np.ndarray, str] | None, np.ndarray | None, np.ndarray | None]:
    tensors_cfg = calibration.get("tensors") if isinstance(calibration.get("tensors"), dict) else {}
    entry = tensors_cfg.get(name)
    if entry is None:
        global_entry = calibration.get("global") if isinstance(calibration.get("global"), dict) else None
        if global_entry is not None:
            side = str(global_entry.get("side", "right")).lower()
            target_dim = shape[1] if side == "right" else shape[0]
            # Apply global basis only when dimension matches.
            for key in ("activations", "basisVectors", "basisMatrix", "basis"):
                val = global_entry.get(key)
                if val is not None:
                    arr = np.asarray(val, dtype=np.float64)
                    if arr.ndim == 2 and (target_dim in arr.shape):
                        entry = global_entry
                    break
        elif "activations" in calibration or "basis" in calibration or "basisVectors" in calibration or "basisMatrix" in calibration:
            side = str(calibration.get("side", "right")).lower()
            target_dim = shape[1] if side == "right" else shape[0]
            for key in ("activations", "basisVectors", "basisMatrix", "basis"):
                val = calibration.get(key)
                if val is not None:
                    arr = np.asarray(val, dtype=np.float64)
                    if arr.ndim == 2 and (target_dim in arr.shape):
                        entry = calibration
                    break

    if not isinstance(entry, dict):
        return None, None, None

    basis_tuple = _orthonormal_basis_from_spec(entry, shape, default_top_k)
    rg = np.asarray(entry["reasoningGrad"], dtype=np.float64) if entry.get("reasoningGrad") is not None else None
    fg = np.asarray(entry["formatGrad"], dtype=np.float64) if entry.get("formatGrad") is not None else None
    return basis_tuple, rg, fg


def run_crane_merge(
    *,
    instruct_path: str | Path,
    thinking_path: str | Path,
    output_path: str | Path,
    calibration_path: str | Path | None = None,
    magnitude_percentile: float = 0.0,
    taylor_threshold: float = 0.0,
    taylor_safety_weight: float = 1.0,
    top_k: int = 8,
    sigmoid_slope: float = 12.0,
    sigmoid_center: float = 0.01,
    preserve_embeddings: bool = True,
    overwrite: bool = False,
) -> dict[str, Any]:
    """Execute streaming layer-by-layer CRANE nullspace merge from instruct + thinking safetensors."""
    inst_p = Path(instruct_path)
    think_p = Path(thinking_path)
    out_p = Path(output_path)
    cal_p = Path(calibration_path) if calibration_path else None

    if out_p.is_symlink():
        raise CraneMergeError(f"symlink-refused: outputPath cannot be a symlink ({out_p}).")
    if out_p.exists() and not overwrite:
        raise CraneMergeError(f"Output checkpoint already exists and overwrite is disabled: {out_p}")
    if out_p.resolve() in (inst_p.resolve(), think_p.resolve()):
        raise CraneMergeError("outputPath must be distinct from instructPath and thinkingPath.")

    inst_meta, inst_tensors, inst_data_start, _ = _read_safetensors_header(inst_p, "instructPath")
    _think_meta, think_tensors, think_data_start, _ = _read_safetensors_header(think_p, "thinkingPath")

    if set(inst_tensors.keys()) != set(think_tensors.keys()):
        diff = sorted(set(inst_tensors.keys()) ^ set(think_tensors.keys()))[:4]
        raise CraneMergeError(f"Tensor keys differ between instruct and thinking checkpoints: {diff}")
    for name, (i_dtype, i_shape, _) in inst_tensors.items():
        t_dtype, t_shape, _ = think_tensors[name]
        if i_shape != t_shape or i_dtype != t_dtype:
            raise CraneMergeError(f"Tensor {name} mismatch: instruct ({i_dtype}, {i_shape}) vs thinking ({t_dtype}, {t_shape}).")

    calibration = _load_calibration(cal_p)

    # Preserve deterministic header layout matching instructPath tensor order.
    ordered_names = [
        name for name, _ in sorted(inst_tensors.items(), key=lambda kv: kv[1][2][0])
    ]
    out_header: dict[str, Any] = {
        "__metadata__": {
            **inst_meta,
            "orvlet_merge_method": "crane-nullspace",
        }
    }
    offset = 0
    for name in ordered_names:
        dtype, shape, (start, end) = inst_tensors[name]
        byte_len = end - start
        out_header[name] = {"dtype": dtype, "shape": list(shape), "data_offsets": [offset, offset + byte_len]}
        offset += byte_len

    encoded_header = json.dumps(out_header, separators=(",", ":")).encode("utf-8")
    pad = (-len(encoded_header)) % 8
    encoded_header += b" " * pad
    out_p.parent.mkdir(parents=True, exist_ok=True)

    tmp_fd, tmp_name = tempfile.mkstemp(prefix=f".{out_p.name}.partial-", dir=str(out_p.parent))
    tmp_p = Path(tmp_name)

    inst_fd = _open_nofollow_ro(inst_p, "instructPath")
    think_fd = _open_nofollow_ro(think_p, "thinkingPath")
    tensor_reports: list[dict[str, Any]] = []
    merged_tensor_count = 0
    preserved_tensor_count = 0
    total_parameters = 0
    changed_parameters = 0
    total_sq_delta = 0.0
    max_abs_delta = 0.0

    try:
        with os.fdopen(tmp_fd, "wb") as out_handle, os.fdopen(inst_fd, "rb", closefd=False) as inst_handle, os.fdopen(
            think_fd, "rb", closefd=False
        ) as think_handle:
            out_handle.write(struct.pack("<Q", len(encoded_header)))
            out_handle.write(encoded_header)

            for name in ordered_names:
                dtype, shape, (i_start, i_end) = inst_tensors[name]
                _, _, (t_start, t_end) = think_tensors[name]
                elem_count = int(np.prod(shape, dtype=np.int64))
                total_parameters += elem_count

                inst_handle.seek(inst_data_start + i_start)
                inst_raw = inst_handle.read(i_end - i_start)

                is_embedding = preserve_embeddings and bool(DEFAULT_EMBEDDING_PATTERN.search(name))
                is_editable_2d = len(shape) == 2 and dtype in FLOAT_DTYPES and not is_embedding

                if not is_editable_2d:
                    out_handle.write(inst_raw)
                    preserved_tensor_count += 1
                    tensor_reports.append(
                        {
                            "name": name,
                            "dtype": dtype,
                            "shape": list(shape),
                            "action": "preserved-verbatim",
                            "reason": "embedding" if is_embedding else ("non-float" if dtype not in FLOAT_DTYPES else "non-2d"),
                            "changed": 0,
                            "total": elem_count,
                            "l2Delta": 0.0,
                            "maxAbsDelta": 0.0,
                        }
                    )
                    continue

                think_handle.seek(think_data_start + t_start)
                think_raw = think_handle.read(t_end - t_start)

                w_inst = _decode_tensor(inst_raw, dtype, shape)
                w_think = _decode_tensor(think_raw, dtype, shape)

                basis_tuple, rg, fg = _resolve_tensor_calibration(name, (shape[0], shape[1]), calibration, top_k)
                basis_mat = basis_tuple[0] if basis_tuple is not None else None
                eig_vals = basis_tuple[1] if basis_tuple is not None else None
                basis_side = basis_tuple[2] if basis_tuple is not None else "right"

                merged_f64, metrics = crane_nullspace_edit_tensor(
                    w_inst,
                    w_think,
                    magnitude_percentile=magnitude_percentile,
                    taylor_threshold=taylor_threshold,
                    taylor_safety_weight=taylor_safety_weight,
                    reasoning_grad=rg,
                    format_grad=fg,
                    basis=basis_mat,
                    eigenvalues=eig_vals,
                    basis_side=basis_side,
                    sigmoid_slope=sigmoid_slope,
                    sigmoid_center=sigmoid_center,
                )
                out_raw = _encode_tensor(merged_f64, dtype)
                if len(out_raw) != len(inst_raw):
                    raise CraneMergeError(f"Encoded byte length mismatch for {name}.")
                out_handle.write(out_raw)

                # Measure true post-quantization delta against instructPath.
                actual_merged = _decode_tensor(out_raw, dtype, shape)
                diff = actual_merged - w_inst
                t_changed = int(np.count_nonzero(diff))
                t_l2 = float(np.linalg.norm(diff))
                t_max = float(np.max(np.abs(diff))) if diff.size > 0 else 0.0
                post_res_norm: float | None = None
                if basis_mat is not None:
                    post_res_norm = float(
                        np.linalg.norm(diff @ basis_mat if basis_side == "right" else basis_mat.T @ diff)
                    )
                changed_parameters += t_changed
                total_sq_delta += t_l2 * t_l2
                max_abs_delta = max(max_abs_delta, t_max)
                merged_tensor_count += 1
                tensor_reports.append(
                    {
                        "name": name,
                        "dtype": dtype,
                        "shape": list(shape),
                        "action": "crane-merged",
                        "changed": t_changed,
                        "total": elem_count,
                        "l2Delta": t_l2,
                        "maxAbsDelta": t_max,
                        "protectedRank": metrics["protectedRank"],
                        "basisSide": metrics["basisSide"],
                        "damping": metrics["damping"],
                        "residualFormatNorm": post_res_norm,
                    }
                )
                del inst_raw, think_raw, w_inst, w_think, merged_f64, out_raw, actual_merged, diff

            out_handle.flush()
            os.fsync(out_handle.fileno())
        os.replace(str(tmp_p), str(out_p))
    except BaseException:
        with contextlib.suppress(OSError):
            tmp_p.unlink()
        raise
    finally:
        with contextlib.suppress(OSError):
            os.close(inst_fd)
        with contextlib.suppress(OSError):
            os.close(think_fd)

    instruct_sha256 = _sha256_file_nofollow(inst_p, "instructPath")
    thinking_sha256 = _sha256_file_nofollow(think_p, "thinkingPath")
    output_sha256 = _sha256_file_nofollow(out_p, "outputPath")
    output_bytes = out_p.stat().st_size

    return {
        "ok": True,
        "method": "crane-nullspace",
        "instruct": {"path": str(inst_p), "sha256": instruct_sha256, "bytes": inst_p.stat().st_size},
        "thinking": {"path": str(think_p), "sha256": thinking_sha256, "bytes": think_p.stat().st_size},
        "output": {"path": str(out_p), "sha256": output_sha256, "bytes": output_bytes},
        "params": {
            "magnitudePercentile": float(magnitude_percentile),
            "taylorThreshold": float(taylor_threshold),
            "taylorSafetyWeight": float(taylor_safety_weight),
            "topK": int(top_k),
            "sigmoidSlope": float(sigmoid_slope),
            "sigmoidCenter": float(sigmoid_center),
            "preserveEmbeddings": bool(preserve_embeddings),
        },
        "summary": {
            "tensorCount": len(ordered_names),
            "mergedTensorCount": merged_tensor_count,
            "preservedTensorCount": preserved_tensor_count,
            "totalParameters": total_parameters,
            "changedParameters": changed_parameters,
            "changedFraction": (changed_parameters / total_parameters) if total_parameters > 0 else 0.0,
            "l2Delta": float(np.sqrt(total_sq_delta)),
            "maxAbsDelta": max_abs_delta,
            "peakRssBytes": _peak_rss_bytes(),
        },
        "tensors": tensor_reports,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Streaming CRANE nullspace merge over local safetensors.")
    parser.add_argument("--instruct", required=True)
    parser.add_argument("--thinking", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--calibration", default=None)
    parser.add_argument("--magnitude-percentile", type=float, default=0.0)
    parser.add_argument("--taylor-threshold", type=float, default=0.0)
    parser.add_argument("--taylor-safety-weight", type=float, default=1.0)
    parser.add_argument("--top-k", type=int, default=8)
    parser.add_argument("--sigmoid-slope", type=float, default=12.0)
    parser.add_argument("--sigmoid-center", type=float, default=0.01)
    parser.add_argument("--no-preserve-embeddings", action="store_true")
    parser.add_argument("--overwrite", action="store_true")
    args = parser.parse_args(argv)

    proto_out = sys.stdout
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = run_crane_merge(
                instruct_path=args.instruct,
                thinking_path=args.thinking,
                output_path=args.output,
                calibration_path=args.calibration,
                magnitude_percentile=args.magnitude_percentile,
                taylor_threshold=args.taylor_threshold,
                taylor_safety_weight=args.taylor_safety_weight,
                top_k=args.top_k,
                sigmoid_slope=args.sigmoid_slope,
                sigmoid_center=args.sigmoid_center,
                preserve_embeddings=not args.no_preserve_embeddings,
                overwrite=args.overwrite,
            )
    except Exception as exc:
        proto_out.write(json.dumps({"ok": False, "error": str(exc)}, allow_nan=False) + "\n")
        proto_out.flush()
        return 1

    proto_out.write(json.dumps(result, allow_nan=False) + "\n")
    proto_out.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
