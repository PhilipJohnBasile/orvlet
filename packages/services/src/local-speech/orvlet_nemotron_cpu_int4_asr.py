#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Opt-in CPU-only symmetric group-32 int4 Nemotron-3.5-ASR-Streaming-0.6B worker (AX-12b, arXiv:2604.14493).

Frees 100% of Apple Silicon GPU/MPS bandwidth and VRAM for active LLM serving by pinning
all execution strictly to CPU (`CUDA_VISIBLE_DEVICES=""`, `ORVLET_DISABLE_MPS=1`,
`torch.device("cpu")`), quantizing 2-D linear projection weights into symmetric group-32
int4 nibbles + float16 group scales (>= 3.5x memory reduction vs FP16), and processing
incoming 16 kHz mono PCM16 audio through a bounded incremental ring buffer with zero
reprocessed prior bytes (`reprocessedBytes: 0`).

Strictly offline (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `sys.addaudithook`).
"""

from __future__ import annotations

import base64
import contextlib
import ipaddress
import json
import os
import resource
import socket
import sys
import traceback
from typing import Any

os.environ["CUDA_VISIBLE_DEVICES"] = ""
os.environ["PYTORCH_ENABLE_MPS_FALLBACK"] = "0"
os.environ["ORVLET_DISABLE_MPS"] = "1"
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
    """Install sys.addaudithook and socket guards blocking non-loopback network access."""

    def _audit(event: str, args: tuple[Any, ...]) -> None:
        if event == "socket.connect":
            sock = args[0] if len(args) > 0 else None
            addr = args[1] if len(args) > 1 else None
            if sock is not None and getattr(sock, "family", None) == getattr(socket, "AF_UNIX", -1):
                return
            if not _is_local_socket_address(addr):
                raise PermissionError("network-refused: CPU int4 ASR worker cannot open outbound sockets.")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError("network-refused: CPU int4 ASR worker cannot resolve non-loopback hosts.")
        elif event in ("urllib.Request", "http.client.connect"):
            raise PermissionError(f"network-refused: CPU int4 ASR worker blocked audit event {event}.")

    if not getattr(install_offline_guard, "_installed", False):
        sys.addaudithook(_audit)
        orig_connect = socket.socket.connect
        orig_connect_ex = socket.socket.connect_ex

        def _guarded_connect(self: socket.socket, address: Any) -> Any:
            if not _is_local_socket_address(address, self.family):
                raise PermissionError("network-refused: CPU int4 ASR worker cannot open outbound sockets.")
            return orig_connect(self, address)

        def _guarded_connect_ex(self: socket.socket, address: Any) -> int:
            if not _is_local_socket_address(address, self.family):
                raise PermissionError("network-refused: CPU int4 ASR worker cannot open outbound sockets.")
            return orig_connect_ex(self, address)

        socket.socket.connect = _guarded_connect  # type: ignore[method-assign]
        socket.socket.connect_ex = _guarded_connect_ex  # type: ignore[method-assign]
        install_offline_guard._installed = True  # type: ignore[attr-defined]


install_offline_guard()

with contextlib.redirect_stdout(sys.stderr):
    import numpy as np


INT4_GROUP_SIZE = 32
INT4_QUANT_MAX = 7


def _peak_rss_bytes() -> int:
    rss = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    return rss if sys.platform == "darwin" else rss * 1024


def pack_symmetric_int4_group32(weights: np.ndarray, group_size: int = INT4_GROUP_SIZE) -> dict[str, Any]:
    """Pack a 1-D or 2-D weight array into symmetric group-32 int4 nibbles + float16 scales."""
    if group_size <= 0 or group_size % 2 != 0:
        raise ValueError("group_size must be a positive even integer.")
    arr = np.asarray(weights, dtype=np.float32)
    if arr.ndim not in (1, 2) or arr.size == 0:
        raise ValueError("weights must be a non-empty 1-D or 2-D float array.")

    orig_shape = tuple(int(d) for d in arr.shape)
    rows = 1 if arr.ndim == 1 else orig_shape[0]
    cols = orig_shape[-1]
    pad_cols = (-cols) % group_size
    padded_cols = cols + pad_cols
    mat = arr.reshape(rows, cols)
    if pad_cols > 0:
        mat = np.pad(mat, ((0, 0), (0, pad_cols)), mode="constant", constant_values=0.0)

    num_groups = rows * (padded_cols // group_size)
    grouped = mat.reshape(num_groups, group_size)
    max_abs = np.max(np.abs(grouped), axis=1, keepdims=True)
    scales_f16 = np.where(max_abs > 0.0, max_abs / float(INT4_QUANT_MAX), 1.0).astype(np.float16)
    scales_f32 = scales_f16.astype(np.float32)

    q = np.clip(np.rint(grouped / scales_f32), -INT4_QUANT_MAX, INT4_QUANT_MAX).astype(np.int8)
    u = (q + 8).astype(np.uint8)
    low = u[:, 0::2]
    high = u[:, 1::2]
    packed = (low | (high << 4)).astype(np.uint8)

    fp16_bytes = int(np.prod(orig_shape, dtype=np.int64)) * 2
    packed_bytes = int(packed.nbytes + scales_f16.nbytes)
    compression_ratio = float(fp16_bytes / packed_bytes) if packed_bytes > 0 else 1.0
    return {
        "scheme": "symmetric-int4",
        "groupSize": int(group_size),
        "origShape": orig_shape,
        "paddedCols": int(padded_cols),
        "packed": packed,
        "scales": scales_f16,
        "fp16Bytes": fp16_bytes,
        "packedBytes": packed_bytes,
        "compressionRatio": compression_ratio,
    }


def dequantize_symmetric_int4_group32(spec: dict[str, Any]) -> np.ndarray:
    """Dequantize a symmetric group-32 int4 packed weight descriptor back to float32."""
    packed = np.asarray(spec["packed"], dtype=np.uint8)
    scales = np.asarray(spec["scales"], dtype=np.float16).astype(np.float32)
    orig_shape = tuple(int(d) for d in spec["origShape"])
    group_size = int(spec["groupSize"])
    padded_cols = int(spec["paddedCols"])
    rows = 1 if len(orig_shape) == 1 else orig_shape[0]
    cols = orig_shape[-1]

    low = (packed & 0x0F).astype(np.int8) - 8
    high = ((packed >> 4) & 0x0F).astype(np.int8) - 8
    unpacked = np.empty((packed.shape[0], group_size), dtype=np.float32)
    unpacked[:, 0::2] = low
    unpacked[:, 1::2] = high
    restored = (unpacked * scales).reshape(rows, padded_cols)[:, :cols]
    return restored.reshape(orig_shape)


def int4_group32_matmul(x: np.ndarray, spec: dict[str, Any], bias: np.ndarray | None = None) -> np.ndarray:
    """Evaluate x @ W.T + bias on CPU using symmetric group-32 int4 weights."""
    w_f32 = dequantize_symmetric_int4_group32(spec)
    out = np.asarray(x, dtype=np.float32) @ w_f32.T
    if bias is not None:
        out = out + np.asarray(bias, dtype=np.float32)
    return out


class IncrementalRingAudioState:
    """Fixed-capacity ring buffer for zero-reprocessing incremental PCM16 pre-emphasis + framing."""

    def __init__(self, n_fft: int = 512, hop_length: int = 160, capacity: int = 16384) -> None:
        self.n_fft = n_fft
        self.hop_length = hop_length
        self.preemph = 0.97
        self.capacity = max(capacity, n_fft * 8)
        self.buf = np.zeros(self.capacity, dtype=np.float32)
        self.head = 0
        self.count = 0
        self.has_prev_sample = False
        self.prev_raw_sample = 0.0
        self.reprocessed_bytes = 0
        self.total_samples = 0
        # Seed centered STFT frame 0 with n_fft // 2 zeros.
        self._push_array(np.zeros(self.n_fft // 2, dtype=np.float32))

    def _push_array(self, values: np.ndarray) -> None:
        n = int(values.size)
        if n == 0:
            return
        if n > self.capacity - self.count:
            # Grow deterministically only if an unusually huge burst arrives.
            new_cap = max(self.capacity * 2, self.count + n + self.n_fft)
            new_buf = np.zeros(new_cap, dtype=np.float32)
            cur = self._peek(self.count)
            new_buf[: cur.size] = cur
            self.buf = new_buf
            self.capacity = new_cap
            self.head = 0
        write_pos = (self.head + self.count) % self.capacity
        first = min(n, self.capacity - write_pos)
        self.buf[write_pos : write_pos + first] = values[:first]
        if first < n:
            self.buf[: n - first] = values[first:]
        self.count += n

    def _peek(self, n: int) -> np.ndarray:
        if n <= 0:
            return np.zeros(0, dtype=np.float32)
        first = min(n, self.capacity - self.head)
        if first == n:
            return self.buf[self.head : self.head + n].copy()
        return np.concatenate([self.buf[self.head :], self.buf[: n - first]])

    def _consume(self, n: int) -> None:
        drop = min(n, self.count)
        self.head = (self.head + drop) % self.capacity
        self.count -= drop

    def push_pcm16_for_window(self, pcm16_bytes: bytes, is_final: bool) -> tuple[np.ndarray | None, int]:
        if len(pcm16_bytes) % 2 != 0:
            raise ValueError("PCM16 chunk length must be an even number of bytes.")
        samples = np.frombuffer(pcm16_bytes, dtype="<i2").astype(np.float32) / 32768.0
        if samples.size > 0:
            self.total_samples += int(samples.size)
            pre = np.empty_like(samples)
            if not self.has_prev_sample:
                pre[0] = samples[0]
                if samples.size > 1:
                    pre[1:] = samples[1:] - self.preemph * samples[:-1]
                self.has_prev_sample = True
            else:
                pre[0] = samples[0] - self.preemph * self.prev_raw_sample
                if samples.size > 1:
                    pre[1:] = samples[1:] - self.preemph * samples[:-1]
            self.prev_raw_sample = float(samples[-1])
            self._push_array(pre)

        if is_final and self.has_prev_sample:
            self._push_array(np.zeros(self.n_fft // 2, dtype=np.float32))

        if self.count < self.n_fft:
            return None, int(samples.size)

        num_frames = (self.count - self.n_fft) // self.hop_length + 1
        consumed = num_frames * self.hop_length
        windowed_len = (num_frames - 1) * self.hop_length + self.n_fft
        segment = self._peek(windowed_len)
        self._consume(consumed)
        return segment, int(samples.size)


def _slaney_mel_filters_np(sr: int = 16000, n_fft: int = 512, n_mels: int = 128) -> np.ndarray:
    def hz_to_mel(f: np.ndarray) -> np.ndarray:
        f_sp = 200.0 / 3.0
        min_log_hz = 1000.0
        logstep = np.log(6.4) / 27.0
        return np.where(f >= min_log_hz, min_log_hz / f_sp + np.log(np.maximum(f, 1e-12) / min_log_hz) / logstep, f / f_sp)

    def mel_to_hz(m: np.ndarray) -> np.ndarray:
        f_sp = 200.0 / 3.0
        min_log_hz = 1000.0
        logstep = np.log(6.4) / 27.0
        min_log_mel = min_log_hz / f_sp
        return np.where(m >= min_log_mel, min_log_hz * np.exp(logstep * (m - min_log_mel)), f_sp * m)

    fftfreqs = np.linspace(0.0, sr / 2.0, n_fft // 2 + 1)
    mel_pts = np.linspace(float(hz_to_mel(np.array([0.0]))[0]), float(hz_to_mel(np.array([sr / 2.0]))[0]), n_mels + 2)
    hz_pts = mel_to_hz(mel_pts)
    fdiff = np.diff(hz_pts)
    ramps = hz_pts[:, None] - fftfreqs[None, :]
    weights = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for idx in range(n_mels):
        lower = -ramps[idx] / fdiff[idx]
        upper = ramps[idx + 2] / fdiff[idx + 1]
        weights[idx] = np.maximum(0.0, np.minimum(lower, upper))
    enorm = 2.0 / (hz_pts[2 : n_mels + 2] - hz_pts[:n_mels])
    weights *= enorm[:, None]
    return weights


def _resolve_nemotron_prompt_id(model_dir: str, language: str | None) -> int:
    proc_path = os.path.join(model_dir, "processor_config.json")
    default_id = 101
    if not os.path.isfile(proc_path):
        return default_id
    with open(proc_path, "r", encoding="utf-8") as handle:
        proc_cfg = json.load(handle)
    prompt_dict: dict[str, int] = proc_cfg.get("prompt_dictionary") or {}
    if not language:
        return int(prompt_dict.get("auto", default_id))
    lang = language.strip()
    if lang in prompt_dict:
        return int(prompt_dict[lang])
    lower_map = {k.lower(): int(v) for k, v in prompt_dict.items()}
    if lang.lower() in lower_map:
        return lower_map[lang.lower()]
    short = lang.split("-")[0].lower()
    if short in lower_map:
        return lower_map[short]
    return int(prompt_dict.get("auto", default_id))


class CpuInt4NemotronSession:
    """Strict CPU-only symmetric group-32 int4 Nemotron-3.5-ASR-Streaming-0.6B session."""

    def __init__(self, model_dir: str, chunk_latency_ms: int, language: str | None, group_size: int = INT4_GROUP_SIZE) -> None:
        try:
            import torch
            import torch.nn as nn
            from transformers import AutoTokenizer, Nemotron3_5AsrForRNNT
            from transformers.cache_utils import DynamicCache
            from transformers.models.nemotron3_5_asr.generation_nemotron3_5_asr import Nemotron3_5AsrRNNTDecoderCache
            from transformers.models.nemotron_asr_streaming.modeling_nemotron_asr_streaming import (
                NemotronAsrStreamingEncoderCausalConvPaddingCache,
            )
        except ImportError as exc:
            raise ImportError(f"missing-dependency: {exc}") from exc

        self._torch = torch
        self.device_policy = "cpu-int4"
        self.device = "cpu-int4"
        self.torch_device = torch.device("cpu")
        self.gpu_memory_bytes = 0
        self.group_size = group_size

        class CpuInt4Linear(nn.Module):
            def __init__(self, orig_linear: Any, grp_size: int) -> None:
                super().__init__()
                w_np = orig_linear.weight.detach().to("cpu").to(torch.float32).numpy()
                self.packed_spec = pack_symmetric_int4_group32(w_np, group_size=grp_size)
                self.bias_np = orig_linear.bias.detach().to("cpu").to(torch.float32).numpy() if orig_linear.bias is not None else None

            def forward(self, x: Any) -> Any:
                w_deq = torch.from_numpy(dequantize_symmetric_int4_group32(self.packed_spec))
                bias_t = torch.from_numpy(self.bias_np) if self.bias_np is not None else None
                return torch.nn.functional.linear(x, w_deq, bias_t)

        def _quantize_linear_layers(module: Any) -> tuple[int, int, int]:
            layers_converted = 0
            fp16_bytes = 0
            packed_bytes = 0
            for child_name, child in list(module.named_children()):
                if isinstance(child, nn.Linear) and hasattr(child, "weight") and child.weight is not None:
                    q_mod = CpuInt4Linear(child, group_size)
                    setattr(module, child_name, q_mod)
                    layers_converted += 1
                    fp16_bytes += q_mod.packed_spec["fp16Bytes"]
                    packed_bytes += q_mod.packed_spec["packedBytes"]
                else:
                    sub_layers, sub_fp16, sub_packed = _quantize_linear_layers(child)
                    layers_converted += sub_layers
                    fp16_bytes += sub_fp16
                    packed_bytes += sub_packed
            return layers_converted, fp16_bytes, packed_bytes

        self.tokenizer = AutoTokenizer.from_pretrained(model_dir, local_files_only=True)
        self.model = (
            Nemotron3_5AsrForRNNT.from_pretrained(model_dir, local_files_only=True, dtype=torch.float32)
            .to(self.torch_device)
            .eval()
        )
        layers_q, fp16_b, packed_b = _quantize_linear_layers(self.model)
        self.quantized_layers = layers_q
        self.fp16_linear_bytes = fp16_b
        self.packed_linear_bytes = packed_b
        self.compression_ratio = float(fp16_b / packed_b) if packed_b > 0 else 1.0

        self.subsampling = int(self.model.config.encoder_config.subsampling_factor)
        self.n_fft = 512
        self.hop_length = 160
        self.win_length = 400
        self.log_guard = float(2**-24)
        self.num_lookahead = max(0, (chunk_latency_ms // 80) - 1)
        self.first_chunk_mel = 1 + self.subsampling * self.num_lookahead
        self.next_chunk_mel = self.subsampling * (self.num_lookahead + 1)

        self.mel_fb = torch.from_numpy(_slaney_mel_filters_np(sr=16000, n_fft=self.n_fft, n_mels=128))
        self.window = torch.hann_window(self.win_length, periodic=False)
        self.ring = IncrementalRingAudioState(n_fft=self.n_fft, hop_length=self.hop_length)

        self.past_kv = DynamicCache(config=self.model.encoder.config)
        self.pad_cache = NemotronAsrStreamingEncoderCausalConvPaddingCache()
        self.dec_cache = Nemotron3_5AsrRNNTDecoderCache(self.model.config)
        self.blank_id = int(self.model.config.blank_token_id)
        self.last_token = torch.tensor([[self.blank_id]], dtype=torch.long, device=self.torch_device)
        prompt_id = _resolve_nemotron_prompt_id(model_dir, language)
        self.prompt_ids = torch.tensor([prompt_id], dtype=torch.long, device=self.torch_device)

        self.mel_tail = torch.zeros((1, 0, 128), dtype=torch.float32, device=self.torch_device)
        self.first_enc_done = False
        self.tokens: list[int] = []

    def _extract_new_mel_frames(self, pcm16_bytes: bytes, is_final: bool) -> tuple[Any, int]:
        torch = self._torch
        segment, sample_count = self.ring.push_pcm16_for_window(pcm16_bytes, is_final=is_final)
        if segment is None:
            return torch.zeros((1, 0, 128), dtype=torch.float32, device=self.torch_device), sample_count
        seg_t = torch.from_numpy(segment)[None, :]
        stft = torch.stft(
            seg_t,
            self.n_fft,
            hop_length=self.hop_length,
            win_length=self.win_length,
            window=self.window,
            return_complex=True,
            pad_mode="constant",
            center=False,
        )
        mag = torch.view_as_real(stft).pow(2).sum(-1)
        mel = torch.log(self.mel_fb @ mag + self.log_guard).permute(0, 2, 1)
        return mel, sample_count

    def _decode_encoder_frames(self, pooler_output: Any) -> None:
        torch = self._torch
        max_sym = int(self.model.max_symbols_per_step)
        for frame_idx in range(pooler_output.shape[1]):
            ef = pooler_output[:, frame_idx : frame_idx + 1, :]
            for _ in range(max_sym):
                dec_h = self.model.decoder(self.last_token, cache=self.dec_cache)
                logits = self.model.joint(
                    encoder_hidden_states=ef[:, :, None, :],
                    decoder_hidden_states=dec_h[:, None, :, :],
                ).squeeze(2)[:, -1, :]
                pred = int(logits.argmax(-1).item())
                if pred == self.blank_id:
                    self.last_token = torch.tensor([[self.blank_id]], dtype=torch.long, device=self.torch_device)
                    break
                self.tokens.append(pred)
                self.last_token = torch.tensor([[pred]], dtype=torch.long, device=self.torch_device)

    def step(self, pcm16_bytes: bytes, is_final: bool) -> dict[str, Any]:
        torch = self._torch
        new_mel, sample_count = self._extract_new_mel_frames(pcm16_bytes, is_final=is_final)
        if new_mel.shape[1] > 0:
            self.mel_tail = torch.cat([self.mel_tail, new_mel], dim=1)

        reused_frames = int(self.past_kv.get_seq_length())
        with torch.no_grad():
            while True:
                req = self.first_chunk_mel if not self.first_enc_done else self.next_chunk_mel
                avail = int(self.mel_tail.shape[1])
                if avail < req:
                    if not is_final or avail == 0:
                        break
                    chunk = torch.nn.functional.pad(self.mel_tail, (0, 0, 0, req - avail))
                    self.mel_tail = torch.zeros((1, 0, 128), dtype=torch.float32, device=self.torch_device)
                else:
                    chunk = self.mel_tail[:, :req, :]
                    self.mel_tail = self.mel_tail[:, req:, :]
                self.first_enc_done = True
                eo = self.model.get_audio_features(
                    input_features=chunk.to(device=self.torch_device, dtype=torch.float32),
                    past_key_values=self.past_kv,
                    padding_cache=self.pad_cache,
                    use_cache=True,
                    num_lookahead_tokens=self.num_lookahead,
                    prompt_ids=self.prompt_ids,
                    output_attention_mask=False,
                )
                self._decode_encoder_frames(eo.pooler_output)
                if avail < req:
                    break

        text = self.tokenizer.decode(self.tokens, skip_special_tokens=True).strip()
        result: dict[str, Any] = {
            "partialText": text,
            "device": self.device,
            "gpuMemoryBytes": self.gpu_memory_bytes,
            "reprocessedBytes": self.ring.reprocessed_bytes,
            "processedSamples": sample_count,
            "cacheFramesReused": reused_frames,
            "peakRssBytes": _peak_rss_bytes(),
        }
        if is_final:
            result["finalizedText"] = text
        return result


def main() -> None:
    proto_out = sys.stdout
    with contextlib.redirect_stdout(sys.stderr):
        session: CpuInt4NemotronSession | None = None
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            req_id: int | None = None
            encoded_resp: str
            try:
                req = json.loads(line)
                req_id = req.get("id")
                op = req.get("op")
                if op == "init":
                    policy = str(req.get("devicePolicy", "cpu-int4"))
                    if policy != "cpu-int4":
                        raise ValueError(f"Unsupported devicePolicy {policy!r}; expected 'cpu-int4'.")
                    model_dir = str(req["modelDir"])
                    chunk_ms = int(req["chunkLatencyMs"])
                    language = req.get("language")
                    group_size = int(req.get("groupSize", INT4_GROUP_SIZE))
                    session = CpuInt4NemotronSession(model_dir, chunk_ms, language, group_size=group_size)
                    resp = {
                        "id": req_id,
                        "ok": True,
                        "device": session.device,
                        "gpuMemoryBytes": session.gpu_memory_bytes,
                        "peakRssBytes": _peak_rss_bytes(),
                        "quantization": {
                            "scheme": "symmetric-int4",
                            "groupSize": session.group_size,
                            "quantizedLayers": session.quantized_layers,
                            "fp16LinearBytes": session.fp16_linear_bytes,
                            "packedLinearBytes": session.packed_linear_bytes,
                            "compressionRatio": session.compression_ratio,
                        },
                    }
                elif op == "step":
                    if session is None:
                        raise RuntimeError("CPU int4 ASR session is not initialized.")
                    pcm_bytes = base64.b64decode(req["pcm16Base64"], validate=True)
                    is_final = bool(req.get("isFinal", False))
                    step_out = session.step(pcm_bytes, is_final=is_final)
                    resp = {"id": req_id, "ok": True, **step_out}
                elif op == "dispose":
                    session = None
                    proto_out.write(json.dumps({"id": req_id, "ok": True}, allow_nan=False) + "\n")
                    proto_out.flush()
                    break
                else:
                    raise ValueError(f"Unsupported worker op: {op!r}")
                encoded_resp = json.dumps(resp, allow_nan=False)
            except ImportError as exc:
                encoded_resp = json.dumps(
                    {"id": req_id, "ok": False, "errorCode": "missing-dependency", "error": str(exc)},
                    allow_nan=False,
                )
            except Exception as exc:
                sys.stderr.write(traceback.format_exc())
                sys.stderr.flush()
                encoded_resp = json.dumps({"id": req_id, "ok": False, "error": str(exc)}, allow_nan=False)
            proto_out.write(encoded_resp + "\n")
            proto_out.flush()


if __name__ == "__main__":
    main()
