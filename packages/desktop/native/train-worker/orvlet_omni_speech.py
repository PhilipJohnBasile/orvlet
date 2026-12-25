# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Run a single local speech job from a private JSON request file."""
import contextlib
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import socket
import sys
import time
import wave

for _k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_OPTIONS"):
    os.environ.pop(_k, None)
os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")


def _is_loopback_host(host):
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


def _is_local_socket_address(address, family=socket.AF_UNSPEC):
    if family == getattr(socket, "AF_UNIX", -1) or isinstance(address, (str, bytes)):
        return True
    if not isinstance(address, tuple) or not address:
        return False
    return _is_loopback_host(address[0])


def _install_offline_guard():
    def _audit(event, args):
        if event == "socket.connect":
            sock = args[0] if len(args) > 0 else None
            addr = args[1] if len(args) > 1 else None
            if sock is not None and sock.family == getattr(socket, "AF_UNIX", -1):
                return
            if not _is_local_socket_address(addr):
                raise PermissionError("network-refused: Local speech workers cannot open network connections.")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError("network-refused: Local speech workers cannot resolve non-loopback hosts.")

    sys.addaudithook(_audit)
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def _guarded_connect(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError("network-refused: Local speech workers cannot open network connections.")
        return orig_connect(self, address)

    def _guarded_connect_ex(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError("network-refused: Local speech workers cannot open network connections.")
        return orig_connect_ex(self, address)

    socket.socket.connect = _guarded_connect
    socket.socket.connect_ex = _guarded_connect_ex


def synthesize(model_dir, job):
    import mlx.core as mx
    import numpy as np
    from mlx_audio.tts.utils import load_model

    start = time.monotonic()
    model = load_model(model_dir, strict=True)
    if model.text_tokenizer is None or model.audio_tokenizer is None:
        raise ValueError("Missing OmniVoice tokenizer.")
    loaded = time.monotonic()
    seed = job.get("seed", 0)
    mx.random.seed(seed)
    outputs = model.generate(text=job["text"], language=job.get("language", "None"),
                             instruct=job.get("voiceDescription", "None"),
                             ref_audio=job.get("referenceAudioPath"), ref_text=job.get("referenceTranscript"),
                             num_steps=job.get("numSteps", 32), class_temperature=job.get("temperature", 0))
    chunks = []
    for output in outputs:
        if output.sample_rate != 24000:
            raise ValueError("Unexpected OmniVoice sample rate.")
        chunks.append(np.asarray(output.audio, dtype=np.float32).reshape(-1))
    audio = np.concatenate(chunks)
    if not audio.size or not np.all(np.isfinite(audio)) or not audio.any():
        raise ValueError("OmniVoice returned empty or invalid audio.")
    path = Path(job["wavPath"])
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
        wav.writeframes((audio.clip(-1, 1) * 32767).round().astype("<i2").tobytes())
    elapsed = time.monotonic() - loaded
    duration = audio.size / 24000
    return dict(wavPath=str(path), sampleRate=24000, durationSeconds=duration, seed=seed,
                elapsedMs=elapsed * 1000, loadMs=(loaded-start)*1000, rtf=elapsed/duration,
                sha256=hashlib.sha256(path.read_bytes()).hexdigest())


def align(model_dir, job):
    from mlx_audio.stt.utils import load_model, load_audio

    language = job.get("language", "English")
    config = json.loads((model_dir / "config.json").read_text())
    supported = config.get("support_languages") if isinstance(config, dict) else None
    if not isinstance(supported, list) or not supported or not all(isinstance(item, str) and item.strip() for item in supported):
        raise ValueError("Forced aligner config.json must define a non-empty support_languages list.")
    if language not in supported:
        raise ValueError("Unsupported forced alignment language.")
    audio = load_audio(job["wavPath"])
    duration = len(audio) / 16000
    if not 0 < duration <= 600:
        raise ValueError("Forced alignment requires at most ten minutes of audio.")
    model = load_model(model_dir, model_type="qwen3_forced_aligner", strict=True)
    result = model.generate(audio=audio, text=job["transcript"], language=language)
    words = []
    cursor = 0
    for word in job.get("words", job["transcript"].split()):
        tokens, _ = model.aligner_processor.encode_timestamp(word, language)
        items = result.items[cursor:cursor+len(tokens)]
        if [item.text for item in items] != tokens:
            raise ValueError("Alignment units differ from the supplied words.")
        cursor += len(tokens)
        matched = bool(items and 0 <= items[0].start_time < items[-1].end_time <= duration)
        words.append(dict(word=word, matched=matched,
                          startMs=round(items[0].start_time*1000) if matched else None,
                          endMs=round(items[-1].end_time*1000) if matched else None))
    if cursor != len(result.items):
        raise ValueError("Alignment produced unexpected extra units.")
    return dict(durationSeconds=duration, words=words)


if __name__ == "__main__":
    _install_offline_guard()
    request = json.loads(Path(sys.argv[2]).read_text())
    model_dir = Path(request["modelDir"]).resolve(strict=True)
    with contextlib.redirect_stdout(sys.stderr):
        try:
            result = {"omnivoice": synthesize, "forced-align": align}[sys.argv[1]](model_dir, request)
        except ImportError as exc:
            print(json.dumps({"missingDependency": exc.name or "mlx_audio"}), file=sys.__stdout__)
            sys.exit(0)
    print(json.dumps(result, allow_nan=False))
