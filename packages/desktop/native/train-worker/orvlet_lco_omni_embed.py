#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Persistent offline stdio JSON-lines worker for LCO-Embedding-Omni-3B/7B (#3277).

Encodes all 4 modalities (text, image, audio, video) into a single unified L2-normalized
embedding space using Qwen2_5OmniThinkerForConditionalGeneration + Sentence Transformers
chat template + last-token pooling, with optional Matryoshka truncation.

Strictly offline (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, zero network requests).
"""

from __future__ import annotations

import base64
import contextlib
import ipaddress
import json
import math
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import traceback
import wave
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
                raise PermissionError("network-refused: LCO-Embedding-Omni workers cannot open network connections.")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError("network-refused: LCO-Embedding-Omni workers cannot resolve non-loopback hosts.")

    sys.addaudithook(_audit)
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def _guarded_connect(self: socket.socket, address: Any) -> Any:
        if not _is_local_socket_address(address, self.family):
            raise PermissionError("network-refused: LCO-Embedding-Omni workers cannot open network connections.")
        return orig_connect(self, address)

    def _guarded_connect_ex(self: socket.socket, address: Any) -> int:
        if not _is_local_socket_address(address, self.family):
            raise PermissionError("network-refused: LCO-Embedding-Omni workers cannot open network connections.")
        return orig_connect_ex(self, address)

    socket.socket.connect = _guarded_connect  # type: ignore[method-assign]
    socket.socket.connect_ex = _guarded_connect_ex  # type: ignore[method-assign]


_install_offline_guard()

with contextlib.redirect_stdout(sys.stderr):
    import numpy as np
    import torch
    import torch.nn.functional as F
    from transformers import AutoTokenizer, Qwen2_5OmniThinkerForConditionalGeneration, WhisperFeatureExtractor


def _find_binary(name: str) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    for prefix in ("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"):
        candidate = os.path.join(prefix, name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def _smart_resize(height: int, width: int, factor: int, min_pixels: int, max_pixels: int) -> tuple[int, int]:
    if max(height, width) / max(1, min(height, width)) > 200:
        raise ValueError(f"Image aspect ratio exceeds 200: {width}x{height}")
    h_bar = round(height / factor) * factor
    w_bar = round(width / factor) * factor
    if h_bar * w_bar > max_pixels:
        beta = math.sqrt((height * width) / max_pixels)
        h_bar = max(factor, math.floor(height / beta / factor) * factor)
        w_bar = max(factor, math.floor(width / beta / factor) * factor)
    elif h_bar * w_bar < min_pixels:
        beta = math.sqrt(min_pixels / (height * width))
        h_bar = math.ceil(height * beta / factor) * factor
        w_bar = math.ceil(width * beta / factor) * factor
    return max(factor, h_bar), max(factor, w_bar)


def _decode_image_rgb(item: dict[str, Any]) -> np.ndarray:
    """Decodes an image file or base64 payload into uint8 (H, W, 3) RGB numpy array."""
    local_path = item.get("localPath")
    tmp_path: str | None = None
    try:
        if not local_path:
            b64 = item.get("bytesBase64")
            if not isinstance(b64, str) or not b64:
                raise ValueError("Image item missing localPath and bytesBase64")
            raw = base64.b64decode(b64, validate=True)
            fd, tmp_path = tempfile.mkstemp(prefix="orvlet-img-", suffix=".bin")
            with os.fdopen(fd, "wb") as handle:
                handle.write(raw)
            local_path = tmp_path

        try:
            from PIL import Image  # type: ignore

            with Image.open(local_path) as img:
                return np.asarray(img.convert("RGB"), dtype=np.uint8)
        except ImportError:
            pass

        ffprobe = _find_binary("ffprobe")
        ffmpeg = _find_binary("ffmpeg")
        if not ffprobe or not ffmpeg:
            raise RuntimeError("Neither PIL nor ffmpeg/ffprobe is available to decode image.")

        probe = subprocess.run(
            [ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", local_path],
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        streams = json.loads(probe.stdout).get("streams") or []
        if not streams:
            raise ValueError(f"No image stream found in {local_path}")
        width = int(streams[0]["width"])
        height = int(streams[0]["height"])
        dec = subprocess.run(
            [ffmpeg, "-v", "error", "-i", local_path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
            capture_output=True,
            check=True,
            timeout=15,
        )
        expected = width * height * 3
        if len(dec.stdout) < expected:
            raise ValueError(f"Decoded image buffer too short ({len(dec.stdout)} < {expected})")
        return np.frombuffer(dec.stdout[:expected], dtype=np.uint8).reshape((height, width, 3)).copy()
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)


def _decode_audio_16k(item: dict[str, Any]) -> np.ndarray:
    """Decodes WAV (stdlib wave) or compressed audio (ffmpeg) to 16 kHz mono float32."""
    local_path = item.get("localPath")
    tmp_path: str | None = None
    try:
        if not local_path:
            b64 = item.get("bytesBase64")
            if not isinstance(b64, str) or not b64:
                raise ValueError("Audio item missing localPath and bytesBase64")
            raw = base64.b64decode(b64, validate=True)
            fd, tmp_path = tempfile.mkstemp(prefix="orvlet-aud-", suffix=".bin")
            with os.fdopen(fd, "wb") as handle:
                handle.write(raw)
            local_path = tmp_path

        try:
            with wave.open(local_path, "rb") as wf:
                channels = wf.getnchannels()
                sampwidth = wf.getsampwidth()
                rate = wf.getframerate()
                frames = wf.readframes(wf.getnframes())
            if sampwidth == 2:
                pcm = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
            elif sampwidth == 4:
                pcm = np.frombuffer(frames, dtype="<i4").astype(np.float32) / 2147483648.0
            elif sampwidth == 1:
                pcm = (np.frombuffer(frames, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
            else:
                raise ValueError(f"Unsupported WAV sample width: {sampwidth}")
            if channels > 1:
                pcm = pcm.reshape(-1, channels).mean(axis=1)
            if rate != 16000 and pcm.size > 0:
                new_len = max(1, int(round(pcm.size * 16000.0 / rate)))
                pcm = np.interp(np.linspace(0, pcm.size - 1, new_len), np.arange(pcm.size), pcm).astype(np.float32)
            return pcm
        except wave.Error:
            pass

        ffmpeg = _find_binary("ffmpeg")
        if not ffmpeg:
            raise RuntimeError("Audio is not PCM WAV and ffmpeg is not available.")
        dec = subprocess.run(
            [ffmpeg, "-v", "error", "-i", local_path, "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"],
            capture_output=True,
            check=True,
            timeout=30,
        )
        return np.frombuffer(dec.stdout, dtype="<i2").astype(np.float32) / 32768.0
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)


def _decode_video_frames(item: dict[str, Any], target_fps: float = 1.0, max_frames: int = 16) -> tuple[np.ndarray, float]:
    """Decodes video frames to uint8 (T, H, W, 3) RGB numpy array via ffmpeg/ffprobe."""
    local_path = item.get("localPath")
    tmp_path: str | None = None
    try:
        if not local_path:
            b64 = item.get("bytesBase64")
            if not isinstance(b64, str) or not b64:
                raise ValueError("Video item missing localPath and bytesBase64")
            raw = base64.b64decode(b64, validate=True)
            fd, tmp_path = tempfile.mkstemp(prefix="orvlet-vid-", suffix=".mp4")
            with os.fdopen(fd, "wb") as handle:
                handle.write(raw)
            local_path = tmp_path

        ffprobe = _find_binary("ffprobe")
        ffmpeg = _find_binary("ffmpeg")
        if not ffprobe or not ffmpeg:
            raise RuntimeError("ffmpeg/ffprobe is required to decode video items.")

        probe = subprocess.run(
            [ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,duration", "-of", "json", local_path],
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        streams = json.loads(probe.stdout).get("streams") or []
        if not streams:
            raise ValueError(f"No video stream found in {local_path}")
        width = int(streams[0]["width"])
        height = int(streams[0]["height"])
        dec = subprocess.run(
            [
                ffmpeg,
                "-v",
                "error",
                "-i",
                local_path,
                "-vf",
                f"fps={target_fps}",
                "-frames:v",
                str(max_frames),
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "pipe:1",
            ],
            capture_output=True,
            check=True,
            timeout=30,
        )
        frame_bytes = width * height * 3
        num_frames = len(dec.stdout) // frame_bytes
        if num_frames == 0:
            # Short clip shorter than 1/target_fps: fall back to extracting first frame directly.
            dec = subprocess.run(
                [ffmpeg, "-v", "error", "-i", local_path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
                capture_output=True,
                check=True,
                timeout=15,
            )
            num_frames = len(dec.stdout) // frame_bytes
        if num_frames == 0:
            raise ValueError(f"Could not decode any video frames from {local_path}")
        frames = np.frombuffer(dec.stdout[: num_frames * frame_bytes], dtype=np.uint8).reshape((num_frames, height, width, 3)).copy()
        return frames, target_fps
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)


class LcoOmniEmbedder:
    """Offline 4-modality embedder for LCO-Embedding-Omni-3B/7B."""

    def __init__(self, model_dir: str) -> None:
        self.model_dir = model_dir
        self.device = "mps" if torch.backends.mps.is_available() else "cpu"
        self.dtype = torch.bfloat16 if self.device == "mps" else torch.float32

        self.tokenizer = AutoTokenizer.from_pretrained(model_dir, local_files_only=True)
        self.feature_extractor = WhisperFeatureExtractor.from_pretrained(model_dir, local_files_only=True)
        self.model = (
            Qwen2_5OmniThinkerForConditionalGeneration.from_pretrained(model_dir, local_files_only=True, dtype=self.dtype)
            .to(self.device)
            .eval()
        )

        # Load preprocessing constants & chat template from checkpoint.
        with open(os.path.join(model_dir, "preprocessor_config.json"), "r", encoding="utf-8") as handle:
            preproc = json.load(handle)
        self.image_mean = torch.tensor(preproc.get("image_mean", [0.48145466, 0.4578275, 0.40821073]), dtype=torch.float32).view(1, 3, 1, 1)
        self.image_std = torch.tensor(preproc.get("image_std", [0.26862954, 0.26130258, 0.27577711]), dtype=torch.float32).view(1, 3, 1, 1)
        self.patch_size = int(preproc.get("patch_size", 14))
        self.temporal_patch_size = int(preproc.get("temporal_patch_size", 2))
        self.merge_size = int(preproc.get("merge_size", 2))
        self.min_pixels = int(preproc.get("min_pixels", 56 * 56))
        self.max_pixels = int(preproc.get("max_pixels", 12845056))
        self.video_min_pixels = 128 * 28 * 28
        self.video_max_pixels = 256 * 28 * 28

        st_template_path = os.path.join(model_dir, "additional_chat_templates", "sentence_transformers.jinja")
        root_template_path = os.path.join(model_dir, "chat_template.jinja")
        template_path = st_template_path if os.path.isfile(st_template_path) else root_template_path
        with open(template_path, "r", encoding="utf-8") as handle:
            self.chat_template = handle.read()

        pooling_path = os.path.join(model_dir, "1_Pooling", "config.json")
        self.native_dim = int(self.model.config.text_config.hidden_size)
        if os.path.isfile(pooling_path):
            with open(pooling_path, "r", encoding="utf-8") as handle:
                pool_cfg = json.load(handle)
                if isinstance(pool_cfg.get("embedding_dimension"), int):
                    self.native_dim = int(pool_cfg["embedding_dimension"])

    def _format_prompt(self, modality: str, text_value: str | None = None) -> str:
        if modality == "text":
            content: Any = [{"type": "text", "text": text_value or ""}]
        elif modality == "image":
            content = [{"type": "image"}]
        elif modality == "audio":
            content = [{"type": "audio"}]
        elif modality == "video":
            content = [{"type": "video"}]
        else:
            raise ValueError(f"Unsupported modality: {modality}")
        messages = [{"role": "user", "content": content}]
        return self.tokenizer.apply_chat_template(
            messages,
            chat_template=self.chat_template,
            tokenize=False,
            add_generation_prompt=True,
        )

    def _patchify_images(self, rgb: np.ndarray) -> tuple[torch.Tensor, torch.Tensor]:
        # rgb: (H, W, 3) uint8 -> tensor (1, 3, H, W)
        t = torch.from_numpy(rgb).permute(2, 0, 1).unsqueeze(0).to(torch.float32)
        factor = self.patch_size * self.merge_size
        rh, rw = _smart_resize(t.shape[-2], t.shape[-1], factor, self.min_pixels, min(self.max_pixels, 1280 * 28 * 28))
        t = F.interpolate(t, size=(rh, rw), mode="bicubic", align_corners=False).clamp(0.0, 255.0)
        t = ((t / 255.0) - self.image_mean) / self.image_std
        grid_h, grid_w = rh // self.patch_size, rw // self.patch_size
        patches = t.reshape(
            1, 3, grid_h // self.merge_size, self.merge_size, self.patch_size, grid_w // self.merge_size, self.merge_size, self.patch_size
        ).permute(0, 2, 5, 3, 6, 1, 4, 7)
        flatten = patches.unsqueeze(6).expand(-1, -1, -1, -1, -1, -1, self.temporal_patch_size, -1, -1).reshape(
            grid_h * grid_w, 3 * self.temporal_patch_size * self.patch_size * self.patch_size
        )
        grid_thw = torch.tensor([[1, grid_h, grid_w]], dtype=torch.long)
        return flatten, grid_thw

    def _patchify_videos(self, frames: np.ndarray) -> tuple[torch.Tensor, torch.Tensor]:
        # frames: (T, H, W, 3) uint8 -> tensor (1, T, 3, H, W)
        t = torch.from_numpy(frames).permute(0, 3, 1, 2).to(torch.float32)
        factor = self.patch_size * self.merge_size
        rh, rw = _smart_resize(t.shape[-2], t.shape[-1], factor, self.video_min_pixels, self.video_max_pixels)
        t = F.interpolate(t, size=(rh, rw), mode="bicubic", align_corners=False).clamp(0.0, 255.0)
        t = ((t / 255.0) - self.image_mean) / self.image_std
        num_frames = t.shape[0]
        pad = (-num_frames) % self.temporal_patch_size
        if pad:
            t = torch.cat([t, t[-1:].expand(pad, -1, -1, -1)], dim=0)
            num_frames += pad
        grid_t = num_frames // self.temporal_patch_size
        grid_h, grid_w = rh // self.patch_size, rw // self.patch_size
        patches = t.view(
            1,
            grid_t,
            self.temporal_patch_size,
            3,
            grid_h // self.merge_size,
            self.merge_size,
            self.patch_size,
            grid_w // self.merge_size,
            self.merge_size,
            self.patch_size,
        ).permute(0, 1, 4, 7, 5, 8, 3, 2, 6, 9)
        flatten = patches.reshape(grid_t * grid_h * grid_w, 3 * self.temporal_patch_size * self.patch_size * self.patch_size)
        grid_thw = torch.tensor([[grid_t, grid_h, grid_w]], dtype=torch.long)
        return flatten, grid_thw

    def encode_item(self, item: dict[str, Any]) -> list[float]:
        modality = str(item["modality"])
        model_inputs: dict[str, Any] = {}

        if modality == "text":
            prompt = self._format_prompt("text", str(item["text"]))
        elif modality == "image":
            prompt = self._format_prompt("image")
            rgb = _decode_image_rgb(item)
            pixel_values, image_grid_thw = self._patchify_images(rgb)
            seq_len = int(image_grid_thw[0].prod().item()) // (self.merge_size**2)
            prompt = prompt.replace("<|IMAGE|>", "<|IMAGE|>" * seq_len, 1)
            model_inputs["pixel_values"] = pixel_values.to(device=self.device, dtype=self.dtype)
            model_inputs["image_grid_thw"] = image_grid_thw.to(device=self.device)
        elif modality == "audio":
            prompt = self._format_prompt("audio")
            pcm = _decode_audio_16k(item)
            afeat = self.feature_extractor(pcm, sampling_rate=16000, padding="max_length", return_attention_mask=True, return_tensors="pt")
            feat_mask = afeat["attention_mask"]
            input_lengths = (feat_mask.sum(-1) - 1) // 2 + 1
            audio_len = int(((input_lengths - 2) // 2 + 1).item())
            prompt = prompt.replace("<|AUDIO|>", "<|AUDIO|>" * audio_len, 1)
            model_inputs["input_features"] = afeat["input_features"].to(device=self.device, dtype=self.dtype)
            model_inputs["feature_attention_mask"] = feat_mask.to(device=self.device)
        elif modality == "video":
            prompt = self._format_prompt("video")
            frames, fps = _decode_video_frames(item)
            pixel_values_videos, video_grid_thw = self._patchify_videos(frames)
            seq_len = int(video_grid_thw[0].prod().item()) // (self.merge_size**2)
            prompt = prompt.replace("<|VIDEO|>", "<|VIDEO|>" * seq_len, 1)
            model_inputs["pixel_values_videos"] = pixel_values_videos.to(device=self.device, dtype=self.dtype)
            model_inputs["video_grid_thw"] = video_grid_thw.to(device=self.device)
            model_inputs["video_second_per_grid"] = torch.tensor([self.temporal_patch_size / fps], dtype=torch.float32, device=self.device)
        else:
            raise ValueError(f"Unsupported modality: {modality}")

        text_inputs = self.tokenizer([prompt], padding=False, return_tensors="pt")
        model_inputs["input_ids"] = text_inputs["input_ids"].to(device=self.device)
        model_inputs["attention_mask"] = text_inputs["attention_mask"].to(device=self.device)

        with torch.no_grad():
            outputs = self.model(**model_inputs, output_hidden_states=True, return_dict=True)
            last_hidden = outputs.hidden_states[-1]
            # Last non-pad token pooling (left/unpadded single sample -> index -1).
            vec = last_hidden[0, -1, :].float()
            vec = F.normalize(vec, p=2, dim=-1)
            return vec.cpu().tolist()

    def encode_batch(self, items: list[dict[str, Any]], matryoshka_dim: int | None = None) -> list[list[float]]:
        vectors: list[list[float]] = []
        for item in items:
            vec = self.encode_item(item)
            if matryoshka_dim is not None:
                if matryoshka_dim > len(vec):
                    raise ValueError(f"Requested matryoshkaDim {matryoshka_dim} exceeds native dimension {len(vec)}")
                t = torch.tensor(vec[:matryoshka_dim], dtype=torch.float32)
                t = F.normalize(t, p=2, dim=-1)
                vec = t.tolist()
            vectors.append(vec)
        return vectors


def main() -> None:
    proto_out = sys.stdout
    with contextlib.redirect_stdout(sys.stderr):
        embedder: LcoOmniEmbedder | None = None
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            req_id: int | None = None
            resp = None
            encoded_resp: str
            try:
                req = json.loads(line)
                req_id = req.get("id")
                op = req.get("op")
                if op == "init":
                    model_dir = str(req["modelDir"])
                    embedder = LcoOmniEmbedder(model_dir)
                    resp = {"id": req_id, "ok": True, "device": embedder.device, "nativeDimension": embedder.native_dim}
                elif op == "embed":
                    if embedder is None:
                        raise RuntimeError("LCO-Embedding-Omni worker is not initialized.")
                    items = req.get("items") or []
                    dim_raw = req.get("matryoshkaDim")
                    matryoshka_dim = int(dim_raw) if isinstance(dim_raw, int) else None
                    vectors = embedder.encode_batch(items, matryoshka_dim=matryoshka_dim)
                    resp = {"id": req_id, "ok": True, "vectors": vectors}
                elif op == "dispose":
                    embedder = None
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
