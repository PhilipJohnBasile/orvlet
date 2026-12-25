# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Offline Audio Studio worker for YuE2 singing vocals and MOSS-SoundEffect SFX (rows 2644, 2924)."""
import argparse
import hashlib
import importlib.util
import ipaddress
import json
import os
import socket
import sys
import time
import wave

for _k in (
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
    os.environ.pop(_k, None)
os.environ.update(
    HF_HUB_OFFLINE="1",
    TRANSFORMERS_OFFLINE="1",
    DIFFUSERS_OFFLINE="1",
    HF_HUB_DISABLE_TELEMETRY="1",
)

YUE2_MODEL_ID = "m-a-p/YuE2-3B"
MOSS_SFX_MODEL_ID = "OpenMOSS-Team/MOSS-SoundEffect"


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


def install_offline_guard():
    def _audit(event, args):
        if event == "socket.connect":
            sock = args[0] if len(args) > 0 else None
            addr = args[1] if len(args) > 1 else None
            if sock is not None and sock.family == getattr(socket, "AF_UNIX", -1):
                return
            if not _is_local_socket_address(addr):
                raise PermissionError(f"network-refused: audio worker runs offline only ({addr})")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError(f"network-refused: DNS refused in offline mode ({host})")

    sys.addaudithook(_audit)
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def _guarded_connect(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError(f"network-refused: audio worker runs offline only ({address})")
        return orig_connect(self, address)

    def _guarded_connect_ex(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError(f"network-refused: audio worker runs offline only ({address})")
        return orig_connect_ex(self, address)

    socket.socket.connect = _guarded_connect
    socket.socket.connect_ex = _guarded_connect_ex


def emit(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def fail(code, message, exit_code=2):
    emit({"event": "error", "ok": False, "errorCode": code, "message": message})
    sys.exit(exit_code)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def write_pcm16_wav_atomic(samples, sample_rate, output_path):
    import numpy as np

    arr = np.asarray(samples, dtype=np.float32).reshape(-1)
    if arr.size == 0 or not np.all(np.isfinite(arr)):
        raise ValueError("Generated audio waveform is empty or non-finite.")
    peak = float(np.max(np.abs(arr)))
    if peak > 0.99:
        arr = arr * (0.99 / peak)
    pcm = (np.clip(arr, -1.0, 1.0) * 32767.0).astype("<i2")

    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    tmp_path = f"{output_path}.tmp.{os.getpid()}.wav"
    try:
        with wave.open(tmp_path, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(int(sample_rate))
            w.writeframes(pcm.tobytes())
        os.replace(tmp_path, output_path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    return int(pcm.shape[0])


YUE2_BACKBONE = "YuE2-3B-Q8_0.gguf"
YUE2_VAE = "YuE2-Vae-F32.gguf"


def run_yue2(args):
    """Sings the song with yue2.cpp's yue-synth (GGML Metal) on the YuE2-3B GGUF set: style tags, sectioned lyrics and, when
    given, the song's melody score as ABC (`cot: melody`), so YuE2 sings the melody the user wrote."""
    import subprocess

    model_dir = os.path.realpath(args.model_dir)
    if not os.path.isdir(model_dir):
        fail("missing-yue2-weights", f"YuE2 model directory does not exist: {args.model_dir}")
    backbone = os.path.join(model_dir, YUE2_BACKBONE)
    vae = os.path.join(model_dir, YUE2_VAE)
    missing = [name for name, path in ((YUE2_BACKBONE, backbone), (YUE2_VAE, vae)) if not os.path.isfile(path)]
    if missing:
        fail("missing-yue2-weights", f"The YuE2 folder has no {', '.join(missing)}.")
    synth = os.path.realpath(args.synth) if args.synth else ""
    if not synth or not os.path.isfile(synth) or not os.access(synth, os.X_OK):
        fail("missing-yue2-dependency", "Name the built yue-synth binary of yue2.cpp (yue2Synth in the audio routes).", exit_code=3)
    if not args.lyrics.strip():
        fail("lyrics-required", "YuE2 vocal generation requires non-empty lyrics.")
    if not (20.0 <= args.bpm <= 300.0):
        fail("invalid-bpm", f"BPM must be in [20, 300]; got {args.bpm}.")
    if not (1.0 <= args.seconds <= 300.0):
        fail("invalid-duration", f"Duration must be in [1, 300] seconds; got {args.seconds}.")
    abc = ""
    if args.abc_file:
        with open(args.abc_file, "r", encoding="utf-8") as handle:
            abc = handle.read()

    emit({
        "event": "start",
        "route": "local-yue2",
        "modelId": YUE2_MODEL_ID,
        "vocals": True,
        "bpm": args.bpm,
        "style": args.style,
        "scoreConditioned": bool(abc.strip()),
        "localFilesOnly": True,
    })

    output = os.path.realpath(args.output)
    work = os.path.dirname(output)
    os.makedirs(work, exist_ok=True)
    style = args.style.strip() or args.prompt.strip()
    body = {
        "style": f"{style}, {int(round(args.bpm))} BPM",
        "lyrics": args.lyrics,
        "cot": "melody" if abc.strip() else "full",
        "abc": abc,
        "duration": float(args.seconds),
        "lm_seed": int(args.seed),
        "seed": int(args.seed),
        "output_format": "wav16",
    }
    request_path = os.path.join(work, "yue2-request.json")
    with open(request_path, "w", encoding="utf-8") as handle:
        json.dump(body, handle)
    score_path = os.path.join(work, "yue2-score.abc")
    raw_path = os.path.join(work, "yue2-raw.wav")
    started = time.time()
    run = subprocess.run(
        [synth, "--model", backbone, "--vae", vae, "--request", request_path, "--out", raw_path, "--score", score_path],
        capture_output=True,
        text=True,
    )
    if run.returncode != 0 or not os.path.isfile(raw_path):
        fail("yue2-failed", f"yue-synth failed (exit {run.returncode}): {(run.stderr or run.stdout)[-800:]}")
    os.replace(raw_path, output)
    with wave.open(output, "rb") as w:
        sample_rate = w.getframerate()
        frames = w.getnframes()
        channels = w.getnchannels()
    sung_score = ""
    if os.path.isfile(score_path):
        with open(score_path, "r", encoding="utf-8") as handle:
            sung_score = handle.read()
    emit({
        "event": "done",
        "ok": True,
        "route": "local-yue2",
        "modelId": YUE2_MODEL_ID,
        "license": "CC-BY-NC-4.0",
        "engine": "yue2.cpp yue-synth",
        "vocals": True,
        "bpm": args.bpm,
        "style": args.style,
        "scoreConditioned": bool(abc.strip()),
        "scoreSha256": hashlib.sha256(abc.encode("utf-8")).hexdigest() if abc.strip() else None,
        "scoreSung": sung_score[:20000],
        "lyricsLength": len(args.lyrics.strip()),
        "sampleRate": sample_rate,
        "channels": channels,
        "frames": frames,
        "seconds": round(frames / float(sample_rate), 3),
        "elapsedSeconds": round(time.time() - started, 3),
        "outputPath": output,
        "sha256": sha256_file(output),
        "weightsSha256": sha256_file(backbone),
    })


def resolve_codec_dir(model_dir, explicit_codec_dir):
    if explicit_codec_dir:
        return os.path.realpath(explicit_codec_dir)
    sibling = os.path.join(os.path.dirname(model_dir), "OpenMOSS-Team--MOSS-Audio-Tokenizer")
    if os.path.isdir(sibling):
        return sibling
    return None


def run_moss_soundeffect(args):
    model_dir = os.path.realpath(args.model_dir)
    if not os.path.isdir(model_dir) or not os.path.isfile(os.path.join(model_dir, "config.json")):
        fail("missing-moss-weights", f"MOSS-SoundEffect model directory must contain config.json: {args.model_dir}")
    codec_dir = resolve_codec_dir(model_dir, args.codec_dir)
    if not codec_dir or not os.path.isdir(codec_dir):
        fail("missing-moss-tokenizer", "MOSS-Audio-Tokenizer directory is required alongside MOSS-SoundEffect.")
    if not args.prompt.strip():
        fail("invalid-prompt", "MOSS-SoundEffect prompt must be non-empty.")
    if not (0.5 <= args.seconds <= 60.0):
        fail("invalid-duration", f"Duration must be in [0.5, 60] seconds; got {args.seconds}.")

    tokens = max(8, int(round(args.seconds * 12.5))) if args.tokens is None else int(args.tokens)
    emit({
        "event": "start",
        "route": "mlx-moss-soundeffect",
        "modelId": MOSS_SFX_MODEL_ID,
        "tokens": tokens,
        "localFilesOnly": True,
    })

    started = time.time()
    if importlib.util.find_spec("mlx_audio") is None:
        fail("missing-moss-dependency", "mlx_audio package is not installed in this Python environment.", exit_code=3)
        return

    import mlx.core as mx
    import mlx_audio.tts
    import numpy as np

    mx.random.seed(args.seed)
    model = mlx_audio.tts.load(model_dir, lazy=True)
    outputs = list(
        model.generate(
            text="",
            ambient_sound=args.prompt.strip(),
            tokens=tokens,
            max_tokens=tokens + 8,
            audio_tokenizer_source=codec_dir,
        )
    )
    if not outputs:
        fail("empty-audio", "MOSS-SoundEffect returned no audio frames.")
    sample_rate = int(getattr(outputs[0], "sample_rate", 24000))
    chunks = [np.asarray(chunk.audio, dtype=np.float32).reshape(-1) for chunk in outputs]
    audio = np.concatenate(chunks)
    target_samples = int(round(args.seconds * sample_rate))
    if audio.size > target_samples > 0:
        audio = audio[:target_samples]

    frames = write_pcm16_wav_atomic(audio, sample_rate, os.path.realpath(args.output))
    emit({
        "event": "done",
        "ok": True,
        "route": "mlx-moss-soundeffect",
        "modelId": MOSS_SFX_MODEL_ID,
        "prompt": args.prompt.strip(),
        "tokens": tokens,
        "sampleRate": sample_rate,
        "frames": frames,
        "seconds": round(frames / float(sample_rate), 3),
        "elapsedSeconds": round(time.time() - started, 3),
        "outputPath": os.path.realpath(args.output),
        "sha256": sha256_file(os.path.realpath(args.output)),
    })


def parse_args():
    parser = argparse.ArgumentParser(prog="orvlet_audio_worker.py")
    sub = parser.add_subparsers(dest="command", required=True)

    p_yue = sub.add_parser("yue2")
    p_yue.add_argument("--model-dir", required=True)
    p_yue.add_argument("--prompt", required=True)
    p_yue.add_argument("--lyrics", required=True)
    p_yue.add_argument("--style", default="")
    p_yue.add_argument("--bpm", type=float, default=120.0)
    p_yue.add_argument("--seconds", type=float, default=15.0)
    p_yue.add_argument("--seed", type=int, default=0)
    p_yue.add_argument("--vocals", action="store_true", default=True)
    p_yue.add_argument("--synth", default=None)
    p_yue.add_argument("--abc-file", default=None)
    p_yue.add_argument("--output", required=True)

    p_sfx = sub.add_parser("moss-soundeffect")
    p_sfx.add_argument("--model-dir", required=True)
    p_sfx.add_argument("--codec-dir", default=None)
    p_sfx.add_argument("--prompt", required=True)
    p_sfx.add_argument("--seconds", type=float, default=4.0)
    p_sfx.add_argument("--tokens", type=int, default=None)
    p_sfx.add_argument("--seed", type=int, default=0)
    p_sfx.add_argument("--output", required=True)

    return parser.parse_args()


def main():
    install_offline_guard()
    args = parse_args()
    if args.command == "yue2":
        run_yue2(args)
    elif args.command == "moss-soundeffect":
        run_moss_soundeffect(args)
    else:
        fail("unknown-command", f"Unknown command: {args.command}")


if __name__ == "__main__":
    main()
