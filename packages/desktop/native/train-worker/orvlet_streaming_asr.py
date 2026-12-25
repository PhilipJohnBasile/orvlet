#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Persistent offline stdio JSON-lines worker for cache-aware streaming edge ASR (#3276).

Supports:
- moonshine-streaming-{tiny,small,medium} (`model_type: "moonshine_streaming"`)
- nvidia/nemotron-3.5-asr-streaming-0.6b (`model_type: "nemotron3_5_asr"`)

Strictly offline (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`). Loads checkpoint weights once
at `init` and preserves incremental encoder/decoder state across `step` calls.
"""

from __future__ import annotations

import base64
import contextlib
import ipaddress
import json
import os
import socket
import sys
import traceback
from typing import Any

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"
for _proxy_key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_OPTIONS"):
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


def _install_offline_guard() -> None:
    def _audit(event: str, args: tuple[Any, ...]) -> None:
        if event == "socket.connect":
            sock = args[0] if len(args) > 0 else None
            addr = args[1] if len(args) > 1 else None
            if sock is not None and getattr(sock, "family", None) == getattr(socket, "AF_UNIX", -1):
                return
            if not _is_local_socket_address(addr):
                raise PermissionError("network-refused: streaming ASR workers cannot open network connections.")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError("network-refused: streaming ASR workers cannot resolve non-loopback hosts.")

    sys.addaudithook(_audit)
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def _guarded_connect(self: socket.socket, address: Any) -> Any:
        if not _is_local_socket_address(address, self.family):
            raise PermissionError("network-refused: streaming ASR workers cannot open network connections.")
        return orig_connect(self, address)

    def _guarded_connect_ex(self: socket.socket, address: Any) -> int:
        if not _is_local_socket_address(address, self.family):
            raise PermissionError("network-refused: streaming ASR workers cannot open network connections.")
        return orig_connect_ex(self, address)

    socket.socket.connect = _guarded_connect  # type: ignore[method-assign]
    socket.socket.connect_ex = _guarded_connect_ex  # type: ignore[method-assign]


_install_offline_guard()

with contextlib.redirect_stdout(sys.stderr):
    import numpy as np
    import torch
    from transformers import AutoProcessor, AutoTokenizer


def _slaney_mel_filters(sr: int = 16000, n_fft: int = 512, n_mels: int = 128) -> torch.Tensor:
    def hz_to_mel(f: np.ndarray) -> np.ndarray:
        f_sp = 200.0 / 3.0
        min_log_hz = 1000.0
        logstep = np.log(6.4) / 27.0
        return np.where(
            f >= min_log_hz,
            min_log_hz / f_sp + np.log(np.maximum(f, 1e-12) / min_log_hz) / logstep,
            f / f_sp,
        )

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
    return torch.from_numpy(weights)


def _resolve_nemotron_prompt_id(model_dir: str, language: str | None) -> int:
    proc_path = os.path.join(model_dir, "processor_config.json")
    default_id = 101  # auto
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


class NemotronStreamingSession:
    """True cache-aware incremental streaming session for Nemotron-3.5-ASR-Streaming-0.6B."""

    def __init__(self, model_dir: str, chunk_latency_ms: int, language: str | None) -> None:
        from transformers import Nemotron3_5AsrForRNNT
        from transformers.cache_utils import DynamicCache
        from transformers.models.nemotron3_5_asr.generation_nemotron3_5_asr import Nemotron3_5AsrRNNTDecoderCache
        from transformers.models.nemotron_asr_streaming.modeling_nemotron_asr_streaming import (
            NemotronAsrStreamingEncoderCausalConvPaddingCache,
        )

        self.device = "mps" if torch.backends.mps.is_available() else "cpu"
        self.dtype = torch.bfloat16 if self.device == "mps" else torch.float32
        self.tokenizer = AutoTokenizer.from_pretrained(model_dir, local_files_only=True)
        self.model = Nemotron3_5AsrForRNNT.from_pretrained(model_dir, local_files_only=True, dtype=self.dtype).to(self.device).eval()

        self.subsampling = int(self.model.config.encoder_config.subsampling_factor)
        self.hop_length = 160
        self.win_length = 400
        self.n_fft = 512
        self.preemph = 0.97
        self.log_guard = float(2**-24)

        self.num_lookahead = max(0, (chunk_latency_ms // 80) - 1)
        self.first_chunk_mel = 1 + self.subsampling * self.num_lookahead
        self.next_chunk_mel = self.subsampling * (self.num_lookahead + 1)

        self.mel_fb = _slaney_mel_filters(sr=16000, n_fft=self.n_fft, n_mels=128)
        self.window = torch.hann_window(self.win_length, periodic=False)

        self.past_kv = DynamicCache(config=self.model.encoder.config)
        self.pad_cache = NemotronAsrStreamingEncoderCausalConvPaddingCache()
        self.dec_cache = Nemotron3_5AsrRNNTDecoderCache(self.model.config)
        self.blank_id = int(self.model.config.blank_token_id)
        self.last_token = torch.tensor([[self.blank_id]], dtype=torch.long, device=self.device)
        prompt_id = _resolve_nemotron_prompt_id(model_dir, language)
        self.prompt_ids = torch.tensor([prompt_id], dtype=torch.long, device=self.device)

        # Incremental STFT buffer: pre-seed n_fft // 2 zeros for centered STFT frame 0.
        self.pcm_tail = np.zeros(self.n_fft // 2, dtype=np.float32)
        self.has_prev_sample = False
        self.prev_raw_sample = 0.0
        self.mel_tail = torch.zeros((1, 0, 128), dtype=torch.float32)
        self.first_enc_done = False
        self.tokens: list[int] = []

        # Warm up MPS graph once during init so streaming step latency stays low.
        if self.device == "mps":
            with torch.no_grad():
                warm_past = DynamicCache(config=self.model.encoder.config)
                warm_pad = NemotronAsrStreamingEncoderCausalConvPaddingCache()
                warm_mel = torch.zeros((1, self.first_chunk_mel, 128), dtype=self.dtype, device=self.device)
                eo = self.model.get_audio_features(
                    input_features=warm_mel,
                    past_key_values=warm_past,
                    padding_cache=warm_pad,
                    use_cache=True,
                    num_lookahead_tokens=self.num_lookahead,
                    prompt_ids=self.prompt_ids,
                    output_attention_mask=False,
                )
                warm_dec_cache = Nemotron3_5AsrRNNTDecoderCache(self.model.config)
                dec_h = self.model.decoder(self.last_token, cache=warm_dec_cache)
                _ = self.model.joint(
                    encoder_hidden_states=eo.pooler_output[:, :1, None, :],
                    decoder_hidden_states=dec_h[:, None, :, :],
                )
                torch.mps.synchronize()

    def _extract_new_mel_frames(self, samples: np.ndarray, is_final: bool) -> torch.Tensor:
        if samples.size > 0:
            if not self.has_prev_sample:
                pre = np.empty_like(samples)
                pre[0] = samples[0]
                if samples.size > 1:
                    pre[1:] = samples[1:] - self.preemph * samples[:-1]
                self.has_prev_sample = True
            else:
                pre = np.empty_like(samples)
                pre[0] = samples[0] - self.preemph * self.prev_raw_sample
                if samples.size > 1:
                    pre[1:] = samples[1:] - self.preemph * samples[:-1]
            self.prev_raw_sample = float(samples[-1])
            self.pcm_tail = np.concatenate([self.pcm_tail, pre])

        if is_final and self.has_prev_sample:
            self.pcm_tail = np.concatenate([self.pcm_tail, np.zeros(self.n_fft // 2, dtype=np.float32)])

        if self.pcm_tail.size < self.n_fft:
            return torch.zeros((1, 0, 128), dtype=torch.float32)

        num_frames = (self.pcm_tail.size - self.n_fft) // self.hop_length + 1
        consumed = num_frames * self.hop_length
        windowed_len = (num_frames - 1) * self.hop_length + self.n_fft
        segment = torch.from_numpy(self.pcm_tail[:windowed_len].copy())[None, :]
        self.pcm_tail = self.pcm_tail[consumed:]

        stft = torch.stft(
            segment,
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
        return mel

    def _decode_encoder_frames(self, pooler_output: torch.Tensor) -> None:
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
                    self.last_token = torch.tensor([[self.blank_id]], dtype=torch.long, device=self.device)
                    break
                self.tokens.append(pred)
                self.last_token = torch.tensor([[pred]], dtype=torch.long, device=self.device)

    def step(self, pcm16_bytes: bytes, is_final: bool) -> dict[str, Any]:
        samples = np.frombuffer(pcm16_bytes, dtype="<i2").astype(np.float32) / 32768.0
        new_mel = self._extract_new_mel_frames(samples, is_final=is_final)
        if new_mel.shape[1] > 0:
            self.mel_tail = torch.cat([self.mel_tail, new_mel], dim=1)

        reused_frames = int(self.past_kv.get_seq_length())
        with torch.no_grad():
            while True:
                req = self.first_chunk_mel if not self.first_enc_done else self.next_chunk_mel
                avail = self.mel_tail.shape[1]
                if avail < req:
                    if not is_final or avail == 0:
                        break
                    chunk = torch.nn.functional.pad(self.mel_tail, (0, 0, 0, req - avail))
                    self.mel_tail = torch.zeros((1, 0, 128), dtype=torch.float32)
                else:
                    chunk = self.mel_tail[:, :req, :]
                    self.mel_tail = self.mel_tail[:, req:, :]
                self.first_enc_done = True
                eo = self.model.get_audio_features(
                    input_features=chunk.to(device=self.device, dtype=self.dtype),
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
            "reprocessedBytes": 0,
            "processedSamples": int(samples.size),
            "cacheFramesReused": reused_frames,
        }
        if is_final:
            result["finalizedText"] = text
        return result


class MoonshineStreamingSession:
    """Bounded sliding-window cache-aware session for Moonshine Streaming models."""

    def __init__(self, model_dir: str, chunk_latency_ms: int) -> None:
        from transformers import MoonshineStreamingForConditionalGeneration

        # Moonshine Streaming Tiny/Small/Medium runs fastest (~60 ms) and avoids float16 CMVN overflow on CPU float32.
        self.device = "cpu"
        self.dtype = torch.float32
        self.processor = AutoProcessor.from_pretrained(model_dir, local_files_only=True)
        self.model = MoonshineStreamingForConditionalGeneration.from_pretrained(
            model_dir, local_files_only=True, dtype=self.dtype
        ).to(self.device).eval()

        # Encoder stride: 80 samples/frame * 2 (conv1) * 2 (conv2) = 320 samples (20 ms/token).
        # 6 encoder layers with left_context=16 -> 96 tokens left, 16 tokens right receptive field (+4 conv tokens).
        self.samples_per_token = 320
        self.left_recompute_tokens = 100
        self.right_context_tokens = 16
        self.stable_margin_tokens = self.right_context_tokens + 16
        self.chunk_latency_ms = max(40, int(chunk_latency_ms))
        self.chunk_samples = max(self.samples_per_token, int(round(16000 * self.chunk_latency_ms / 1000)))

        max_pos = int(getattr(self.model.config, "max_position_embeddings", 2048))
        self.max_pos_idx = max(0, max_pos - 1)
        self.max_window_tokens = max(self.left_recompute_tokens + 64, min(max_pos, 1500))
        self.enc_hidden_size = int(getattr(self.model.config.encoder_config, "hidden_size", 288))

        decoder = self.model.model.decoder
        self.num_dec_layers = len(decoder.layers)
        self.frozen_cross_kv: list[tuple[torch.Tensor, torch.Tensor] | None] = [None] * self.num_dec_layers
        self.audio_buffer = np.zeros(0, dtype=np.float32)
        self.buffer_start_token = 0
        self.committed_tokens = 0
        self.total_stream_samples = 0
        self.last_decoded_sample = 0
        self.last_text = ""

    def _evict_committed_audio(self) -> None:
        evict_token = max(self.buffer_start_token, self.committed_tokens - self.left_recompute_tokens)
        if evict_token > self.buffer_start_token:
            drop_samples = min(int(self.audio_buffer.size), (evict_token - self.buffer_start_token) * self.samples_per_token)
            self.audio_buffer = self.audio_buffer[drop_samples:]
            self.buffer_start_token = evict_token

    def step(self, pcm16_bytes: bytes, is_final: bool) -> dict[str, Any]:
        if len(pcm16_bytes) % 2 != 0:
            raise ValueError("PCM16 chunk length must be a multiple of 2 bytes.")
        new_samples = np.frombuffer(pcm16_bytes, dtype="<i2").astype(np.float32) / 32768.0
        prev_total_samples = self.total_stream_samples
        if new_samples.size > 0:
            self.audio_buffer = np.concatenate([self.audio_buffer, new_samples])
            self.total_stream_samples += int(new_samples.size)

        if self.total_stream_samples == 0 or (
            not is_final and (self.total_stream_samples - self.last_decoded_sample) < self.chunk_samples
        ):
            return {
                "partialText": self.last_text,
                **({"finalizedText": self.last_text} if is_final else {}),
                "reprocessedBytes": 0,
                "processedSamples": int(new_samples.size),
                "cacheFramesReused": min(self.committed_tokens, self.max_window_tokens),
            }

        from transformers.cache_utils import DynamicCache, EncoderDecoderCache
        from transformers.models.moonshine_streaming.modeling_moonshine_streaming import (
            MoonshineStreamingEncoderModelOutput,
        )

        reused_frames = min(self.committed_tokens, self.max_window_tokens)
        self._evict_committed_audio()
        start_token = max(self.buffer_start_token, self.committed_tokens - self.left_recompute_tokens)
        start_sample = start_token * self.samples_per_token
        reprocessed_prior_samples = max(0, prev_total_samples - start_sample)
        slice_offset = max(0, start_sample - self.buffer_start_token * self.samples_per_token)
        slice_audio = self.audio_buffer[slice_offset:]

        if slice_audio.size == 0:
            return {
                "partialText": self.last_text,
                **({"finalizedText": self.last_text} if is_final else {}),
                "reprocessedBytes": 0,
                "processedSamples": int(new_samples.size),
                "cacheFramesReused": reused_frames,
            }

        inputs = self.processor(slice_audio, sampling_rate=16000, return_tensors="pt")
        input_values = inputs["input_values"].to(device=self.device, dtype=self.dtype)
        attention_mask = inputs["attention_mask"].to(device=self.device)

        decoder = self.model.model.decoder
        with torch.no_grad():
            enc_out = self.model.model.encoder(input_values=input_values, attention_mask=attention_mask)
            local_hidden = enc_out.last_hidden_state
            drop_overlap = max(0, self.committed_tokens - start_token)
            fresh_hidden = local_hidden[:, drop_overlap:, :]
            fresh_len = int(fresh_hidden.shape[1])

            enc_dec_cache = EncoderDecoderCache(
                DynamicCache(config=self.model.config),
                DynamicCache(config=self.model.config),
            )
            cross_cache = enc_dec_cache.cross_attention_cache
            new_frozen = max(0, fresh_len - self.stable_margin_tokens)
            keep_frozen = max(0, self.max_window_tokens - self.stable_margin_tokens)

            if fresh_len > 0:
                pos_ids = torch.arange(self.committed_tokens, self.committed_tokens + fresh_len, device=self.device).clamp(max=self.max_pos_idx)
                pos_emb = decoder.pos_emb(pos_ids).to(device=self.device, dtype=self.dtype)
                fresh_proj = decoder.proj(fresh_hidden + pos_emb)
            else:
                fresh_proj = None

            for li, layer in enumerate(decoder.layers):
                attn = layer.encoder_attn
                frozen_pair = self.frozen_cross_kv[li]
                if fresh_proj is not None:
                    kv_heads = int(getattr(attn.config, "num_key_value_heads", self.model.config.num_attention_heads))
                    fresh_k = attn.k_proj(fresh_proj).view(1, fresh_len, kv_heads, attn.head_dim).transpose(1, 2)
                    fresh_v = attn.v_proj(fresh_proj).view(1, fresh_len, kv_heads, attn.head_dim).transpose(1, 2)
                    full_k = fresh_k if frozen_pair is None else torch.cat([frozen_pair[0], fresh_k], dim=2)
                    full_v = fresh_v if frozen_pair is None else torch.cat([frozen_pair[1], fresh_v], dim=2)
                    if new_frozen > 0:
                        commit_k = fresh_k[:, :, :new_frozen, :].detach()
                        commit_v = fresh_v[:, :, :new_frozen, :].detach()
                        next_k = commit_k if frozen_pair is None else torch.cat([frozen_pair[0], commit_k], dim=2)
                        next_v = commit_v if frozen_pair is None else torch.cat([frozen_pair[1], commit_v], dim=2)
                        if next_k.shape[2] > keep_frozen > 0:
                            next_k = next_k[:, :, -keep_frozen:, :]
                            next_v = next_v[:, :, -keep_frozen:, :]
                        self.frozen_cross_kv[li] = (next_k, next_v)
                else:
                    if frozen_pair is None:
                        raise RuntimeError("Moonshine streaming encoder produced zero frames with empty cache.")
                    full_k, full_v = frozen_pair

                if full_k.shape[2] > self.max_window_tokens:
                    full_k = full_k[:, :, -self.max_window_tokens:, :]
                    full_v = full_v[:, :, -self.max_window_tokens:, :]
                cross_cache.update(full_k, full_v, li)
                enc_dec_cache.is_updated[li] = True

            if new_frozen > 0:
                self.committed_tokens += new_frozen
                self._evict_committed_audio()

            active_frames = int(cross_cache.layers[0].keys.shape[2]) if self.num_dec_layers > 0 else fresh_len
            dummy_enc = MoonshineStreamingEncoderModelOutput(
                last_hidden_state=torch.zeros((1, 1, self.enc_hidden_size), dtype=self.dtype, device=self.device),
                attention_mask=None,
            )
            max_tokens = max(16, min(192, int(active_frames * self.samples_per_token / 16000 * 12) + 16))
            gen_ids = self.model.generate(
                encoder_outputs=dummy_enc,
                past_key_values=enc_dec_cache,
                max_new_tokens=max_tokens,
            )
            text = self.processor.batch_decode(gen_ids, skip_special_tokens=True)[0].strip()

        self.last_decoded_sample = self.total_stream_samples
        self.last_text = text
        result: dict[str, Any] = {
            "partialText": text,
            "reprocessedBytes": int(reprocessed_prior_samples * 2),
            "processedSamples": int(new_samples.size),
            "cacheFramesReused": int(reused_frames),
        }
        if is_final:
            result["finalizedText"] = text
        return result


def main() -> None:
    proto_out = sys.stdout
    with contextlib.redirect_stdout(sys.stderr):
        session: NemotronStreamingSession | MoonshineStreamingSession | None = None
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
                    model_id = str(req["modelId"])
                    model_dir = str(req["modelDir"])
                    chunk_ms = int(req["chunkLatencyMs"])
                    language = req.get("language")
                    if model_id.startswith("nemotron"):
                        session = NemotronStreamingSession(model_dir, chunk_ms, language)
                    else:
                        session = MoonshineStreamingSession(model_dir, chunk_ms)
                    resp = {"id": req_id, "ok": True, "device": session.device}
                elif op == "step":
                    if session is None:
                        raise RuntimeError("Worker session is not initialized.")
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
            except Exception as exc:
                sys.stderr.write(traceback.format_exc())
                sys.stderr.flush()
                encoded_resp = json.dumps({"id": req_id, "ok": False, "error": str(exc)}, allow_nan=False)
            proto_out.write(encoded_resp + "\n")
            proto_out.flush()


if __name__ == "__main__":
    main()
