# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Managed offline LTX-Video worker (specs/local-video-endpoint.md, row 2922)."""
import argparse
import hashlib
import inspect
import ipaddress
import json
import math
import os
import socket
import sys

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
                raise PermissionError(f"network-refused: LTX-Video worker runs offline only ({addr})")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError(f"network-refused: DNS refused in offline mode ({host})")

    sys.addaudithook(_audit)
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def _guarded_connect(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError(f"network-refused: LTX-Video worker runs offline only ({address})")
        return orig_connect(self, address)

    def _guarded_connect_ex(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError(f"network-refused: LTX-Video worker runs offline only ({address})")
        return orig_connect_ex(self, address)

    socket.socket.connect = _guarded_connect
    socket.socket.connect_ex = _guarded_connect_ex


def emit(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def fail(code, message, exit_code=2):
    emit({"event": "error", "ok": False, "errorCode": code, "message": message})
    sys.exit(exit_code)


def check_contained_path(raw_path, allowed_root, label):
    resolved = os.path.realpath(raw_path)
    if allowed_root:
        root_real = os.path.realpath(allowed_root)
        if resolved != root_real and not resolved.startswith(root_real + os.sep):
            fail("path-outside-root", f"{label} escapes allowed root: {raw_path}")
    return resolved


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_args():
    parser = argparse.ArgumentParser(prog="orvlet_video_worker.py")
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--negative-prompt", default="worst quality, inconsistent motion, blurry, jittery, distorted")
    parser.add_argument("--output", required=True)
    parser.add_argument("--allowed-root", default=None)
    parser.add_argument("--reference-image", default=None)
    parser.add_argument("--width", type=int, default=704)
    parser.add_argument("--height", type=int, default=512)
    parser.add_argument("--num-frames", type=int, default=25)
    parser.add_argument("--fps", type=float, default=24.0)
    parser.add_argument("--steps", type=int, default=20)
    parser.add_argument("--guidance-scale", type=float, default=3.5)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--device", default="auto", choices=["auto", "mps", "cuda", "cpu"])
    return parser.parse_args()


def validate_request(args):
    if not args.prompt.strip():
        fail("invalid-prompt", "Prompt must be non-empty.")
    if args.width < 256 or args.width > 1920 or args.height < 256 or args.height > 1088:
        fail("invalid-resolution", "Width (256..1920) and height (256..1088) are out of bounds.")
    if args.width % 32 != 0 or args.height % 32 != 0:
        fail("invalid-resolution", f"Resolution {args.width}x{args.height} must be divisible by 32.")
    if args.num_frames < 9 or args.num_frames > 257 or (args.num_frames - 1) % 8 != 0:
        fail("invalid-frame-count", f"num-frames must satisfy 8k + 1 in [9, 257]; got {args.num_frames}.")
    if not math.isfinite(args.fps) or args.fps < 1.0 or args.fps > 60.0:
        fail("invalid-fps", f"FPS must be in [1, 60]; got {args.fps}.")
    if args.steps < 1 or args.steps > 100:
        fail("invalid-steps", f"Steps must be in [1, 100]; got {args.steps}.")
    if not math.isfinite(args.guidance_scale) or args.guidance_scale < 0.0 or args.guidance_scale > 20.0:
        fail("invalid-guidance", f"Guidance scale must be in [0, 20]; got {args.guidance_scale}.")
    if args.seed < 0 or args.seed > 2147483647:
        fail("invalid-seed", f"Seed must be in [0, 2147483647]; got {args.seed}.")

    model_dir = os.path.realpath(args.model_dir)
    if not os.path.isdir(model_dir) or not os.path.isfile(os.path.join(model_dir, "model_index.json")):
        fail("invalid-model-dir", f"LTX-Video model directory must exist and contain model_index.json: {args.model_dir}")

    output_path = check_contained_path(args.output, args.allowed_root, "outputPath")
    if not output_path.lower().endswith(".mp4"):
        fail("invalid-output-extension", f"Output path must end with .mp4: {output_path}")

    ref_path = None
    if args.reference_image:
        ref_path = check_contained_path(args.reference_image, args.allowed_root, "referenceImagePath")
        if not os.path.isfile(ref_path):
            fail("missing-reference-image", f"Reference image does not exist: {ref_path}")

    return model_dir, output_path, ref_path


def write_mp4_atomic(frames, output_path, fps):
    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    tmp_path = f"{output_path}.tmp.{os.getpid()}.mp4"
    try:
        try:
            from diffusers.utils import export_to_video

            export_to_video(frames, tmp_path, fps=fps)
        except ImportError:
            import imageio.v2 as iio
            import numpy as np

            with iio.get_writer(tmp_path, fps=fps, codec="libx264") as writer:
                for frame in frames:
                    arr = np.asarray(frame)
                    writer.append_data(arr)

        if not os.path.isfile(tmp_path) or os.path.getsize(tmp_path) == 0:
            raise RuntimeError("Encoded MP4 file is empty.")
        os.replace(tmp_path, output_path)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise


def main():
    install_offline_guard()
    args = parse_args()
    model_dir, output_path, ref_path = validate_request(args)
    emit({
        "event": "validated",
        "width": args.width,
        "height": args.height,
        "numFrames": args.num_frames,
        "fps": args.fps,
        "steps": args.steps,
    })

    import diffusers
    import torch

    device = args.device
    if device == "auto":
        if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            device = "mps"
        elif torch.cuda.is_available():
            device = "cuda"
        else:
            device = "cpu"

    emit({"event": "loading", "modelDir": model_dir, "device": device, "localFilesOnly": True})
    if ref_path is not None and hasattr(diffusers, "LTXImageToVideoPipeline"):
        pipe_cls = diffusers.LTXImageToVideoPipeline
    elif hasattr(diffusers, "LTXPipeline"):
        pipe_cls = diffusers.LTXPipeline
    else:
        fail("unsupported-diffusers", "Installed diffusers lacks LTXPipeline.")
        return

    dtype = torch.bfloat16 if device != "cpu" else torch.float32
    try:
        pipe = pipe_cls.from_pretrained(model_dir, torch_dtype=dtype, local_files_only=True)
    except TypeError:
        pipe = pipe_cls.from_pretrained(model_dir, local_files_only=True)
    if hasattr(pipe, "to"):
        pipe = pipe.to(device)

    sig_params = inspect.signature(pipe.__call__).parameters
    accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig_params.values())

    def _on_step(_pipe, step_idx, _t, kwargs):
        done_steps = int(step_idx) + 1
        emit({
            "event": "progress",
            "step": done_steps,
            "totalSteps": args.steps,
            "fraction": round(min(1.0, done_steps / max(1, args.steps)), 4),
        })
        return kwargs

    call_kwargs = {
        "prompt": args.prompt,
        "width": args.width,
        "height": args.height,
        "num_frames": args.num_frames,
        "num_inference_steps": args.steps,
    }
    if "negative_prompt" in sig_params or accepts_var_kw:
        call_kwargs["negative_prompt"] = args.negative_prompt
    if "frame_rate" in sig_params or accepts_var_kw:
        call_kwargs["frame_rate"] = args.fps
    if "guidance_scale" in sig_params or accepts_var_kw:
        call_kwargs["guidance_scale"] = args.guidance_scale
    if "generator" in sig_params or accepts_var_kw:
        call_kwargs["generator"] = torch.Generator(device="cpu").manual_seed(args.seed)
    if "callback_on_step_end" in sig_params:
        call_kwargs["callback_on_step_end"] = _on_step
    if ref_path is not None and ("image" in sig_params or accepts_var_kw):
        from PIL import Image

        call_kwargs["image"] = Image.open(ref_path).convert("RGB")

    output = pipe(**call_kwargs)
    frames = output.frames[0] if hasattr(output, "frames") else output[0]
    emit({"event": "encoding", "frameCount": len(frames), "fps": args.fps})
    write_mp4_atomic(frames, output_path, args.fps)

    duration = round(float(args.num_frames) / float(args.fps), 3)
    emit({
        "event": "done",
        "ok": True,
        "outputPath": output_path,
        "width": args.width,
        "height": args.height,
        "numFrames": args.num_frames,
        "fps": args.fps,
        "durationSeconds": duration,
        "modelId": "Lightricks/LTX-Video",
        "sha256": sha256_file(output_path),
    })


if __name__ == "__main__":
    main()
