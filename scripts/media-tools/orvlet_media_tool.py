#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""A media tool for Orvlet media tool routes (specs/media-tool-routes.md, contract orvlet.media-tool/1).

Orvlet runs this program on this Mac (a local tool route) or on a machine the user owns over SSH (a
runner tool route) with the job folder as the last argument. The folder holds request.json; the tool
writes its outputs to out/ and a small report.json. Exit code 0 means the outputs are complete.

  orvlet_media_tool.py music --model-dir ACE_STEP_DIR [--device auto|mps|cpu] [--steps N] JOB_DIR
  orvlet_media_tool.py video --model-dir COGVIDEOX_2B_DIR --text-encoder-dir T5_XXL_DIR [--device ...] [--steps N] [--guidance G] JOB_DIR
  orvlet_media_tool.py image --model-dir FLUX2_KLEIN_DIR [--device ...] JOB_DIR
  orvlet_media_tool.py sound [--library CC0_LIBRARY_DIR] JOB_DIR
  orvlet_media_tool.py model3d --model-dir IDOL_DIR --dinov3-dir DINOV3_DIR --flux2-dir FLUX2_KLEIN_DIR [--idol-sdk SDK_DIR] JOB_DIR

Models (licence-clean, downloaded by the user, never by this tool; HF_HUB_OFFLINE=1 is set here):
  music  ACE-Step/Ace-Step1.5 (MIT): acestep-v15-turbo DiT, vae and Qwen3-Embedding-0.6B. Needs the
         ACE-Step 1.5 Python package (MIT) importable. The 5 Hz language model is not used.
  video  zai-org/CogVideoX-2b (Apache-2.0) transformer, VAE and tokenizer, with the frozen
         google/t5-v1_1-xxl encoder (Apache-2.0) from any folder that holds it (for example the
         text_encoder_2 folder of black-forest-labs/FLUX.1-schnell). Text-to-video, or video from a
         first image when the request has an input image (video-to-video from a still clip).
  image  black-forest-labs/FLUX.2-klein-4B (Apache-2.0). Text-to-image, or an edit of an input image.
  model3d speridlabs/idol (Apache-2.0): one object image (the request's input) to a 3D Gaussian splat,
         written as a standard binary 3DGS .ply. Needs the idol SDK (Apache-2.0, github.com/speridlabs/idol-sdk)
         importable or named with --idol-sdk, facebook/dinov3-vith16plus-pretrain-lvd1689m (DINOv3 licence, gated
         on Hugging Face) and a FLUX.2 VAE folder with a vae/ subfolder (black-forest-labs/FLUX.2-klein-4B, Apache-2.0).
  sound  No model: seeded procedural synthesis (Python standard library only), optionally layered with
         samples from a CC0 library folder (library.json lists file, tags, licence, source, sha256; a
         sample whose SHA-256 differs is refused). Mono 16-bit PCM WAV at 44.1 or 48 kHz.

It is an example tool, not part of Orvlet's runtime. Orvlet installs nothing and downloads nothing.
"""
import argparse
import hashlib
import json
import math
import os
import random
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import traceback
import wave

CONTRACT = "orvlet.media-tool/1"
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")


class ToolError(Exception):
    """A refusal or failure with a message for the user (exit code 2)."""


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_request(job_dir):
    with open(os.path.join(job_dir, "request.json"), "r", encoding="utf-8") as handle:
        request = json.load(handle)
    if request.get("contract") != CONTRACT:
        raise ToolError(f"request.json is not {CONTRACT}.")
    prompt = request.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ToolError("The request has no prompt.")
    inputs = []
    for relative in request.get("inputs") or []:
        path = os.path.realpath(os.path.join(job_dir, relative))
        if not path.startswith(os.path.realpath(job_dir) + os.sep) or not os.path.isfile(path):
            raise ToolError(f"Input {relative} is not a file in the job folder.")
        inputs.append(path)
    request["_inputs"] = inputs
    return request


def setting(request, name, kind, default, low=None, high=None):
    value = (request.get("settings") or {}).get(name, default)
    if value is None:
        return None
    if kind is int:
        if isinstance(value, bool) or not isinstance(value, (int, float)) or int(value) != value:
            raise ToolError(f"Setting {name} must be a whole number.")
        value = int(value)
    elif kind is float:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ToolError(f"Setting {name} must be a number.")
        value = float(value)
    elif kind is str:
        if not isinstance(value, str):
            raise ToolError(f"Setting {name} must be text.")
    elif kind is bool:
        if not isinstance(value, bool):
            raise ToolError(f"Setting {name} must be true or false.")
    if low is not None and value < low or high is not None and value > high:
        raise ToolError(f"Setting {name} must be between {low} and {high}.")
    return value


def pick_device(requested):
    import torch

    if requested == "auto":
        return "mps" if torch.backends.mps.is_available() else "cpu"
    if requested == "mps" and not torch.backends.mps.is_available():
        raise ToolError("MPS is not available on this machine.")
    return requested


def model_files_digest(root, patterns=(".safetensors", ".pt", ".bin", ".pth")):
    """SHA-256 over the sorted weight files (name, size, SHA-256 of each)."""
    entries = []
    for base, _dirs, files in os.walk(root, followlinks=True):
        for name in files:
            if name.endswith(patterns):
                path = os.path.join(base, name)
                entries.append((os.path.relpath(path, root), os.path.getsize(path), sha256_file(path)))
    entries.sort()
    digest = hashlib.sha256()
    for relative, size, value in entries:
        digest.update(f"{relative}\t{size}\t{value}\n".encode())
    return {"sha256": digest.hexdigest(), "files": [{"path": r, "bytes": s, "sha256": v} for r, s, v in entries]}


def write_wav(path, channels, rate, samples_by_channel):
    """samples_by_channel: list of float sequences in [-1, 1]; 16-bit PCM."""
    frames = len(samples_by_channel[0])
    with wave.open(path, "wb") as handle:
        handle.setnchannels(channels)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        data = bytearray()
        for index in range(frames):
            for channel in range(channels):
                value = max(-1.0, min(1.0, float(samples_by_channel[channel][index])))
                data += struct.pack("<h", int(round(value * 32767)))
        handle.writeframes(bytes(data))


# ── music: ACE-Step 1.5 (DiT only) ─────────────────────────────────────────────────────────────

ACE_COMPONENTS = ("acestep-v15-turbo", "vae", "Qwen3-Embedding-0.6B")


def private_checkpoints(model_dir, work):
    """A checkpoint folder of links to the weights and copies of small files, so nothing the
    ACE-Step code writes (model code sync) reaches the user's model folder."""
    root = os.path.join(work, "checkpoints")
    for component in ACE_COMPONENTS:
        source = os.path.join(model_dir, component)
        if not os.path.isdir(source):
            raise ToolError(f"{model_dir} has no {component} folder.")
        target = os.path.join(root, component)
        os.makedirs(target)
        for name in os.listdir(source):
            path = os.path.join(source, name)
            if os.path.isdir(path):
                continue
            if os.path.getsize(path) > 16 * 1024 * 1024:
                os.symlink(os.path.realpath(path), os.path.join(target, name))
            else:
                shutil.copyfile(path, os.path.join(target, name))
    # ACE-Step checks for its default language model folder; DiT-only use never loads it.
    os.makedirs(os.path.join(root, "acestep-5Hz-lm-1.7B"))
    return root


def run_music(args, request, out_dir, report):
    duration = request.get("durationSeconds")
    if duration is None:
        duration = 10.0
    if duration < 10 or duration > 600:
        raise ToolError("ACE-Step makes 10 to 600 seconds of music.")
    seed = setting(request, "seed", int, 0, 0, 2**31 - 1)
    steps = setting(request, "steps", int, args.steps or 8, 1, 100)
    lyrics = setting(request, "lyrics", str, "[Instrumental]")
    bpm = setting(request, "bpm", int, None, 30, 300)
    device = pick_device(args.device)
    import torch

    torch.set_num_threads(max(1, os.cpu_count() or 1))
    work = tempfile.mkdtemp(prefix="orvlet-ace-")
    try:
        checkpoints = private_checkpoints(args.model_dir, work)
        os.environ["ACESTEP_CHECKPOINTS_DIR"] = checkpoints
        from acestep.handler import AceStepHandler
        from acestep.inference import GenerationConfig, GenerationParams, generate_music
        from acestep.core.generation.handler import init_service_downloads as downloads

        def models_present(self, *, checkpoint_path, config_path, prefer_source, vae_variant=None):
            for component in ACE_COMPONENTS:
                if not os.path.isdir(os.path.join(str(checkpoint_path), component)):
                    return (f"ERROR: {component} is missing; nothing is downloaded.", False)
            return None

        downloads.InitServiceDownloadsMixin._ensure_models_present = models_present
        handler = AceStepHandler()
        status = handler.initialize_service(project_root=work, config_path="acestep-v15-turbo", device=device)
        if handler.model is None:
            raise ToolError(f"ACE-Step did not load: {status}")
        params = GenerationParams(
            caption=request["prompt"][:512],
            lyrics=lyrics,
            instrumental=lyrics.strip() == "[Instrumental]",
            duration=float(duration),
            inference_steps=steps,
            seed=seed,
            thinking=False,
            use_cot_metas=False,
            use_cot_caption=False,
            use_cot_language=False,
            shift=3.0,
            bpm=bpm,
        )
        config = GenerationConfig(batch_size=1, use_random_seed=False, seeds=[seed], audio_format="wav")
        started = time.time()
        result = generate_music(handler, None, params, config, save_dir=os.path.join(work, "save"))
        if not result.success or not result.audios:
            raise ToolError(f"ACE-Step failed: {result.error or result.status_message}")
        audio = result.audios[0]
        tensor = audio["tensor"].float().clamp(-1, 1)
        rate = int(audio["sample_rate"])
        channels = int(tensor.shape[0])
        path = os.path.join(out_dir, "music.wav")
        pcm = (tensor.transpose(0, 1).contiguous().numpy() * 32767).round().astype("<i2")
        with wave.open(path, "wb") as handle:
            handle.setnchannels(channels)
            handle.setsampwidth(2)
            handle.setframerate(rate)
            handle.writeframes(pcm.tobytes())
        report.update({
            "model": "ACE-Step/Ace-Step1.5 acestep-v15-turbo (DiT only, no 5 Hz LM)",
            "license": "MIT",
            "device": device,
            "seed": seed,
            "steps": steps,
            "requestedSeconds": duration,
            "producedSeconds": round(tensor.shape[1] / rate, 3),
            "sampleRate": rate,
            "channels": channels,
            "generateSeconds": round(time.time() - started, 2),
            "weights": {component: model_files_digest(os.path.join(args.model_dir, component))["sha256"] for component in ACE_COMPONENTS},
        })
    finally:
        shutil.rmtree(work, ignore_errors=True)


# ── video: CogVideoX-2b ────────────────────────────────────────────────────────────────────────

def encode_mp4(frames, fps, path):
    """frames: list of HxWx3 uint8 arrays. Encoded by the local ffmpeg (H.264, yuv420p)."""
    height, width = frames[0].shape[0], frames[0].shape[1]
    command = [
        shutil.which("ffmpeg") or "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{width}x{height}", "-r", str(fps), "-i", "-",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", path,
    ]
    process = subprocess.Popen(command, stdin=subprocess.PIPE)
    for frame in frames:
        process.stdin.write(frame.tobytes())
    process.stdin.close()
    if process.wait() != 0:
        raise ToolError("ffmpeg could not encode the clip.")


def run_video(args, request, out_dir, report):
    import numpy as np
    import torch
    from diffusers import CogVideoXDDIMScheduler, CogVideoXPipeline, CogVideoXVideoToVideoPipeline
    from transformers import T5EncoderModel, T5Tokenizer

    if not args.text_encoder_dir:
        raise ToolError("--text-encoder-dir (a google/t5-v1_1-xxl encoder folder) is required.")
    fps = setting(request, "fps", int, 8, 1, 24)
    width = setting(request, "width", int, 720, 128, 1360)
    height = setting(request, "height", int, 480, 128, 768)
    width, height = width - width % 16, height - height % 16
    steps = setting(request, "steps", int, args.steps or 30, 1, 100)
    guidance = setting(request, "guidance", float, args.guidance or 6.0, 1.0, 20.0)
    strength = setting(request, "strength", float, 0.8, 0.1, 1.0)
    seed = setting(request, "seed", int, 0, 0, 2**31 - 1)
    duration = request.get("durationSeconds") or 2.0
    frames = int(round(duration * fps))
    frames = max(9, min(49, 8 * max(1, round((frames - 1) / 8)) + 1))
    device = pick_device(args.device)
    dtype = torch.bfloat16
    torch.set_num_threads(max(1, os.cpu_count() or 1))
    encoder_config = json.load(open(os.path.join(args.text_encoder_dir, "config.json"), encoding="utf-8"))
    if encoder_config.get("d_model") != 4096 or encoder_config.get("num_layers") != 24 or encoder_config.get("vocab_size") != 32128:
        raise ToolError("--text-encoder-dir does not hold a T5 v1.1 XXL encoder.")
    tokenizer = T5Tokenizer.from_pretrained(os.path.join(args.model_dir, "tokenizer"))
    text_encoder = T5EncoderModel.from_pretrained(args.text_encoder_dir, torch_dtype=dtype)
    image_input = next((path for path in request["_inputs"] if path.lower().endswith((".png", ".jpg", ".jpeg"))), None)
    pipeline_class = CogVideoXVideoToVideoPipeline if image_input else CogVideoXPipeline
    pipe = pipeline_class.from_pretrained(args.model_dir, tokenizer=tokenizer, text_encoder=text_encoder, torch_dtype=dtype)
    pipe.scheduler = CogVideoXDDIMScheduler.from_config(pipe.scheduler.config, timestep_spacing="trailing")
    # The scheduler keeps its noise schedule in float64, which MPS cannot multiply with; float32 is
    # what the sampler needs on every device.
    pipe.scheduler.alphas_cumprod = pipe.scheduler.alphas_cumprod.float()
    pipe.scheduler.final_alpha_cumprod = torch.as_tensor(pipe.scheduler.final_alpha_cumprod, dtype=torch.float32)
    # A few buffers (positional embeddings) are built in float64, which MPS cannot hold.
    for component in (pipe.transformer, pipe.vae, pipe.text_encoder):
        for module in component.modules():
            for name, buffer in list(module.named_buffers(recurse=False)):
                if buffer is not None and buffer.dtype == torch.float64:
                    module._buffers[name] = buffer.float()
    pipe.to(device)
    pipe.vae.enable_tiling()
    generator = torch.Generator(device="cpu").manual_seed(seed)
    started = time.time()
    common = dict(prompt=request["prompt"], num_inference_steps=steps, guidance_scale=guidance, generator=generator, output_type="np")
    if image_input:
        from PIL import Image

        still = Image.open(image_input).convert("RGB").resize((width, height))
        result = pipe(video=[still] * frames, strength=strength, height=height, width=width, **common)
    else:
        result = pipe(num_frames=frames, height=height, width=width, **common)
    video = result.frames[0]
    clip = [(np.clip(frame, 0, 1) * 255).round().astype("uint8") for frame in video]
    encode_mp4(clip, fps, os.path.join(out_dir, "clip.mp4"))
    report.update({
        "model": "zai-org/CogVideoX-2b" + (" video-to-video from the input image" if image_input else " text-to-video"),
        "license": "Apache-2.0",
        "textEncoder": "google/t5-v1_1-xxl encoder (Apache-2.0) from " + os.path.basename(os.path.normpath(args.text_encoder_dir)),
        "device": device,
        "seed": seed,
        "steps": steps,
        "guidance": guidance,
        **({"strength": strength} if image_input else {}),
        "frames": len(clip),
        "fps": fps,
        "width": width,
        "height": height,
        "generateSeconds": round(time.time() - started, 2),
        "weights": model_files_digest(args.model_dir)["sha256"],
        "textEncoderWeights": model_files_digest(args.text_encoder_dir)["sha256"],
    })


# ── image: FLUX.2 [klein] 4B ───────────────────────────────────────────────────────────────────

def run_image(args, request, out_dir, report):
    import torch
    from diffusers import Flux2KleinPipeline

    size = setting(request, "size", str, "512x512")
    try:
        width, height = (int(part) for part in size.lower().split("x"))
    except ValueError as error:
        raise ToolError("Setting size looks like 512x512.") from error
    if width % 16 or height % 16 or not (256 <= width <= 2048 and 256 <= height <= 2048):
        raise ToolError("Image sides must be multiples of 16 between 256 and 2048.")
    steps = setting(request, "steps", int, args.steps or 4, 1, 50)
    seed = setting(request, "seed", int, 0, 0, 2**31 - 1)
    count = int(request.get("count") or 1)
    device = pick_device(args.device)
    torch.set_num_threads(max(1, os.cpu_count() or 1))
    pipe = Flux2KleinPipeline.from_pretrained(args.model_dir, torch_dtype=torch.bfloat16)
    pipe.to(device)
    edit = None
    image_input = next((path for path in request["_inputs"] if path.lower().endswith((".png", ".jpg", ".jpeg"))), None)
    if image_input:
        from PIL import Image

        edit = Image.open(image_input).convert("RGB")
    started = time.time()
    for index in range(count):
        generator = torch.Generator(device="cpu").manual_seed(seed + index)
        extra = {"image": edit} if edit is not None else {}
        image = pipe(prompt=request["prompt"], height=height, width=width, num_inference_steps=steps, generator=generator, **extra).images[0]
        image.save(os.path.join(out_dir, f"image-{index + 1}-seed-{seed + index}.png"))
    report.update({
        "model": "black-forest-labs/FLUX.2-klein-4B" + (" edit of the input image" if edit is not None else ""),
        "license": "Apache-2.0",
        "device": device,
        "seed": seed,
        "steps": steps,
        "size": f"{width}x{height}",
        "count": count,
        "generateSeconds": round(time.time() - started, 2),
        "weights": model_files_digest(args.model_dir)["sha256"],
    })


# ── model3d: speridlabs/idol, one image to 3D Gaussians ─────────────────────────────────────────

IDOL_REQUIRED = ("config.json", "denoiser.safetensors", "decoder.safetensors", "decoder_gs.safetensors", "birefnet.safetensors")


def isolate_idol():
    """Keep the local pipeline offline, including Python dependencies outside Hugging Face."""
    import socket

    def offline(event, args):
        if event in {"socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyaddr"}:
            raise PermissionError("model3d runs offline")
        if event in {"socket.connect", "socket.sendto", "socket.sendmsg"}:
            if args[0].family in (socket.AF_INET, socket.AF_INET6):
                raise PermissionError("model3d runs offline")

    sys.addaudithook(offline)


def idol_image(paths):
    message = "A 3D model needs one readable input image (PNG, JPEG or WebP)."
    if len(paths) != 1 or not paths[0].lower().endswith((".png", ".jpg", ".jpeg", ".webp")):
        raise ToolError(message)
    try:
        from PIL import Image
    except ImportError as error:
        raise ToolError("The local idol environment requires Pillow.") from error
    try:
        with Image.open(paths[0], formats=["PNG", "JPEG", "WEBP"]) as image:
            if image.width * image.height > 40_000_000:
                raise ToolError("Use a photo with at most 40 megapixels.")
            image.load()
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise ToolError(message) from error
    return paths[0]


def save_idol_ply(output, path):
    """Rotate the SDK's (x, -z, y) export about X by 180 degrees for a Y-up object."""
    from plyfile import PlyData

    with tempfile.TemporaryDirectory(dir=os.path.dirname(path)) as directory:
        source = os.path.join(directory, "sdk.ply")
        output.save_ply(source)
        ply = PlyData.read(source, mmap=False)
    vertices = ply["vertex"].data
    for field in ("y", "z", "ny", "nz"):
        if field in vertices.dtype.names:
            vertices[field] *= -1
    # Left multiply the SDK's (w, x, y, z) quaternion by (0, 1, 0, 0).
    for first, second in (("rot_0", "rot_1"), ("rot_2", "rot_3")):
        vertices[first], vertices[second] = -vertices[second], vertices[first].copy()
    ply.write(path)


def run_model3d(args, request, out_dir, report):
    isolate_idol()
    image_input = idol_image(request["_inputs"])
    for name in IDOL_REQUIRED:
        if not os.path.isfile(os.path.join(args.model_dir, name)):
            raise ToolError(f"The idol folder has no {name}.")
    if not args.dinov3_dir or not os.path.isfile(os.path.join(args.dinov3_dir, "config.json")):
        raise ToolError("--dinov3-dir must name the facebook/dinov3-vith16plus-pretrain-lvd1689m folder.")
    if not args.flux2_dir or not os.path.isfile(os.path.join(args.flux2_dir, "vae", "config.json")):
        raise ToolError("--flux2-dir must name a FLUX.2 folder with a vae/ subfolder (FLUX.2-klein-4B).")
    if args.idol_sdk:
        sys.path.insert(0, os.path.realpath(args.idol_sdk))
    try:
        import torch
        from idol.pipeline import IdolPipeline
    except ImportError as error:
        raise ToolError(f"The idol SDK is not importable ({error}); name its folder with --idol-sdk.") from error

    mode = setting(request, "mode", str, "synthetic")
    if mode not in ("synthetic", "real"):
        raise ToolError("Setting mode must be synthetic or real.")
    steps = setting(request, "steps", int, args.steps or 50, 1, 200)
    seed = setting(request, "seed", int, 42, 0, 2**31 - 1)
    gaussians = setting(request, "gaussians", int, 262144, 32768, 1048576)
    device = pick_device(args.device)
    torch.manual_seed(seed)
    loaded = time.time()
    pipe = IdolPipeline(args.model_dir, device=device,
                        image_encoders={"dinov3": os.path.realpath(args.dinov3_dir), "flux2_vae": os.path.realpath(args.flux2_dir)})
    if device == "mps":
        torch.mps.synchronize()
    started = time.time()
    output = pipe(image_input, mode=mode, seed=seed, steps=steps, num_gaussians=gaussians)
    if device == "mps":
        torch.mps.synchronize()
    generate_seconds = time.time() - started
    stem = os.path.splitext(os.path.basename(image_input))[0]
    stem = "".join(ch if ch.isalnum() or ch in "._-" else "-" for ch in stem)[:80] or "object"
    ply_path = os.path.join(out_dir, f"{stem}-idol-seed-{seed}.ply")
    save_idol_ply(output, ply_path)
    # The image the model saw stays beside the job (not an output: a model3d job keeps only the splat).
    output.preprocessed_image.save(os.path.join(os.path.dirname(out_dir), "idol-input.png"))
    count = int(output.gaussian.xyz.shape[0])
    report.update({
        "model": "speridlabs/idol",
        "license": "Apache-2.0 (idol); DINOv3 License (image encoder); Apache-2.0 (FLUX.2 klein VAE)",
        "device": device,
        "seed": seed,
        "steps": steps,
        "mode": mode,
        "gaussians": count,
        "camera": output.camera,
        "coordinates": "y-up (sdk x, -y, -z)",
        "loadSeconds": round(started - loaded, 2),
        "generateSeconds": round(generate_seconds, 2),
        "peakMpsBytes": int(torch.mps.driver_allocated_memory()) if device == "mps" else None,
        "weights": model_files_digest(args.model_dir)["sha256"],
        "dinov3Weights": model_files_digest(args.dinov3_dir)["sha256"],
        "flux2VaeWeights": model_files_digest(os.path.join(args.flux2_dir, "vae"))["sha256"],
    })


# ── sound: procedural synthesis and a CC0 library ──────────────────────────────────────────────

RECIPES = {
    "rain": ("ambience", ["rain", "drizzle", "downpour", "shower"]),
    "wind": ("ambience", ["wind", "breeze", "gust", "storm"]),
    "hum": ("ambience", ["hum", "machine", "engine", "fridge", "server", "electric"]),
    "room-tone": ("ambience", ["room", "tone", "interior", "hall", "quiet", "air"]),
    "surf": ("ambience", ["surf", "waves", "ocean", "sea", "shore", "beach"]),
    "impact": ("effect", ["impact", "hit", "slam", "thud", "punch", "door", "knock", "crash", "drop"]),
    "whoosh": ("effect", ["whoosh", "swoosh", "swish", "pass", "fly", "transition"]),
    "click": ("effect", ["click", "tick", "switch", "button", "tap"]),
    "riser": ("effect", ["riser", "rise", "build", "tension", "sweep"]),
    "swell": ("effect", ["swell", "pad", "bloom", "reveal"]),
}


def words(text):
    return {word.strip(".,;:!?\"'()").lower() for word in text.split() if word.strip()}


def choose_recipe(prompt, explicit):
    if explicit:
        if explicit not in RECIPES:
            raise ToolError(f"Unknown sound kind {explicit}. Kinds: {', '.join(sorted(RECIPES))}.")
        return explicit
    found = words(prompt)
    best = max(RECIPES, key=lambda name: (len(found & set(RECIPES[name][1])), name == "impact"))
    if not found & set(RECIPES[best][1]):
        raise ToolError(f"No sound kind matches the prompt; name one in the kind setting ({', '.join(sorted(RECIPES))}).")
    return best


class Noise:
    def __init__(self, seed):
        self.random = random.Random(seed)

    def white(self):
        return self.random.uniform(-1.0, 1.0)


def one_pole(samples, cutoff, rate):
    coefficient = math.exp(-2 * math.pi * cutoff / rate)
    out, previous = [], 0.0
    for value in samples:
        previous = (1 - coefficient) * value + coefficient * previous
        out.append(previous)
    return out


def synthesize(recipe, seconds, rate, seed):
    count = max(1, int(round(seconds * rate)))
    noise = Noise(seed)
    white = [noise.white() for _ in range(count)]
    t = [index / rate for index in range(count)]
    if recipe == "rain":
        bed = one_pole(white, 3500, rate)
        drops = [0.0] * count
        for _ in range(int(seconds * 90)):
            start = noise.random.randrange(count)
            length = int(rate * noise.random.uniform(0.002, 0.012))
            gain = noise.random.uniform(0.2, 0.9)
            for offset in range(min(length, count - start)):
                drops[start + offset] += gain * white[(start + offset * 7) % count] * math.exp(-offset / max(1, length / 4))
        signal = [0.6 * b + 0.5 * d for b, d in zip(bed, drops)]
    elif recipe == "wind":
        slow = one_pole([noise.white() for _ in range(count)], 0.4, rate)
        peak = max(1e-9, max(abs(v) for v in slow))
        body = one_pole(one_pole(white, 600, rate), 900, rate)
        signal = [b * (0.4 + 0.6 * abs(s) / peak) * 3 for b, s in zip(body, slow)]
    elif recipe == "hum":
        signal = [0.5 * math.sin(2 * math.pi * 60 * x) + 0.25 * math.sin(2 * math.pi * 120 * x) + 0.12 * math.sin(2 * math.pi * 180 * x) + 0.02 * w for x, w in zip(t, white)]
    elif recipe == "room-tone":
        signal = [v * 2.5 for v in one_pole(one_pole(white, 250, rate), 400, rate)]
    elif recipe == "surf":
        period = 7.0
        body = one_pole(white, 1200, rate)
        signal = [b * (0.25 + 0.75 * (0.5 - 0.5 * math.cos(2 * math.pi * (x % period) / period)) ** 2) for b, x in zip(body, t)]
    elif recipe == "impact":
        body = [math.sin(2 * math.pi * (55 + 90 * math.exp(-x * 30)) * x) * math.exp(-x * 9) for x in t]
        crack = one_pole(white, 5000, rate)
        signal = [0.9 * b + 0.6 * c * math.exp(-x * 40) for b, c, x in zip(body, crack, t)]
    elif recipe == "whoosh":
        center = seconds / 2
        width = max(0.05, seconds / 4)
        envelope = [math.exp(-((x - center) / width) ** 2) for x in t]
        signal = [e * v * 1.6 for e, v in zip(envelope, one_pole(white, 2500, rate))]
    elif recipe == "click":
        signal = [w * math.exp(-x * 900) + 0.5 * math.sin(2 * math.pi * 2200 * x) * math.exp(-x * 400) for w, x in zip(white, t)]
    elif recipe == "riser":
        phase, signal = 0.0, []
        for index, x in enumerate(t):
            phase += 2 * math.pi * (200 + 1800 * (x / seconds) ** 2) / rate
            signal.append((0.5 * math.sin(phase) + 0.3 * white[index]) * (x / seconds))
    else:  # swell
        signal = [sum(math.sin(2 * math.pi * f * x) for f in (220, 277.2, 329.6)) / 3 * math.sin(math.pi * x / seconds) for x in t]
    return signal


def circular_loop(signal, rate, crossfade_seconds):
    length = len(signal)
    fade = min(int(crossfade_seconds * rate), length // 2)
    if fade < 2:
        return signal, 0.0
    head = signal[:fade]
    body = signal[fade:]
    for index in range(fade):
        weight = index / fade
        body[len(body) - fade + index] = body[len(body) - fade + index] * (1 - weight) + head[index] * weight
    return body, fade / rate


def load_library(directory):
    if not directory:
        return []
    with open(os.path.join(directory, "library.json"), "r", encoding="utf-8") as handle:
        library = json.load(handle)
    samples = []
    for entry in library.get("samples", []):
        if entry.get("license") not in ("CC0-1.0",):
            raise ToolError(f"Library sample {entry.get('id')} is not CC0-1.0; only CC0 samples are used.")
        samples.append(entry)
    return samples


def read_mono_wav(path, rate):
    with wave.open(path, "rb") as handle:
        if handle.getsampwidth() != 2 or handle.getframerate() != rate:
            raise ToolError(f"{os.path.basename(path)} is not 16-bit PCM at {rate} Hz.")
        channels = handle.getnchannels()
        raw = handle.readframes(handle.getnframes())
    values = struct.unpack(f"<{len(raw) // 2}h", raw)
    return [sum(values[index:index + channels]) / channels / 32768 for index in range(0, len(values), channels)]


def run_sound(args, request, out_dir, report):
    seconds = request.get("durationSeconds") or 2.0
    if seconds < 0.05 or seconds > 30:
        raise ToolError("Sounds are 0.05 to 30 seconds long.")
    rate = setting(request, "sampleRate", int, 48000)
    if rate not in (44100, 48000):
        raise ToolError("sampleRate must be 44100 or 48000.")
    seed = setting(request, "seed", int, 1, 0, 2**31 - 1)
    loop = setting(request, "loop", bool, False)
    recipe = choose_recipe(request["prompt"], setting(request, "kind", str, ""))
    category = RECIPES[recipe][0]
    if loop and category != "ambience":
        raise ToolError(f"{recipe} is an effect; only ambience loops.")
    crossfade = 0.25 if loop else 0.0
    signal = synthesize(recipe, seconds + crossfade, rate, seed)
    used = []
    prompt_words = words(request["prompt"]) - {"a", "an", "the", "of", "on", "in", "with", "and"}
    library = load_library(args.library)
    scored = [(len(prompt_words & set(sample.get("tags", []))), sample) for sample in library]
    best = max((score for score, _ in scored), default=0)
    # The samples sharing the most prompt words, chosen by the seed: one for an effect (at the
    # start), up to three for ambience (spread over the length).
    candidates = [sample for score, sample in scored if best > 0 and score == best]
    chooser = random.Random(seed)
    chooser.shuffle(candidates)
    for slot, sample in enumerate(candidates[: 1 if category == "effect" else 3]):
        path = os.path.join(args.library, sample["file"])
        if sha256_file(path) != sample["sha256"]:
            raise ToolError(f"Library sample {sample['id']} changed (SHA-256 differs); it is not used.")
        layer = read_mono_wav(path, rate)
        gain = 10 ** (float(sample.get("gainDb", -6)) / 20)
        offset = 0 if category == "effect" else int(len(signal) * (slot + 0.5) / 3.5)
        for index, value in enumerate(layer):
            if offset + index < len(signal):
                signal[offset + index] += gain * value
        used.append({key: sample.get(key) for key in ("id", "file", "license", "source", "author", "sha256")})
    seam = 0.0
    if loop:
        signal, seam = circular_loop(signal, rate, crossfade)
    edge = min(len(signal) // 4, int(0.005 * rate))
    if not loop and edge > 0:
        for index in range(edge):
            signal[-1 - index] *= index / edge
    peak = max(1e-9, max(abs(value) for value in signal))
    gain = 10 ** (-3 / 20) / peak
    signal = [value * gain for value in signal]
    write_wav(os.path.join(out_dir, f"{recipe}-seed-{seed}.wav"), 1, rate, [signal])
    report.update({
        "model": None,
        "generator": "orvlet procedural sound (standard-library synthesis)" + (" with CC0 samples" if used else ""),
        "license": "Apache-2.0 (tool); samples CC0-1.0",
        "soundKind": recipe,
        "category": category,
        "loopable": bool(loop),
        "loopCrossfadeSeconds": seam,
        "seed": seed,
        "sampleRate": rate,
        "seconds": round(len(signal) / rate, 4),
        "samples": used,
        "why": "No licence-clean learned sound-effect model fits a CPU runner; procedural synthesis is deterministic and CC0 samples carry their own provenance.",
    })


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("kind", choices=["music", "video", "image", "sound", "model3d"])
    parser.add_argument("job_dir")
    parser.add_argument("--model-dir")
    parser.add_argument("--text-encoder-dir")
    parser.add_argument("--library")
    parser.add_argument("--dinov3-dir")
    parser.add_argument("--flux2-dir")
    parser.add_argument("--idol-sdk")
    parser.add_argument("--device", default="auto", choices=["auto", "mps", "cpu"])
    # Defaults for requests that name no steps or guidance (a runner picks what its hardware affords).
    parser.add_argument("--steps", type=int)
    parser.add_argument("--guidance", type=float)
    args = parser.parse_args()
    job_dir = os.path.realpath(args.job_dir)
    out_dir = os.path.join(job_dir, "out")
    os.makedirs(out_dir, exist_ok=True)
    report = {"contract": CONTRACT, "kind": args.kind, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    try:
        request = read_request(job_dir)
        if args.kind != "sound" and not args.model_dir:
            raise ToolError("--model-dir is required.")
        {"music": run_music, "video": run_video, "image": run_image, "sound": run_sound, "model3d": run_model3d}[args.kind](args, request, out_dir, report)
        report["ok"] = True
    except Exception as error:  # every failure leaves no output and says why
        message = str(error) if isinstance(error, ToolError) else f"{type(error).__name__}: {error}"
        report.update({"ok": False, "error": message[:2000]})
        for name in os.listdir(out_dir):
            os.remove(os.path.join(out_dir, name))
        if not isinstance(error, ToolError):
            traceback.print_exc()
        print(message, file=sys.stderr)
        return 2 if isinstance(error, ToolError) else 1
    finally:
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with open(os.path.join(job_dir, "report.json"), "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
