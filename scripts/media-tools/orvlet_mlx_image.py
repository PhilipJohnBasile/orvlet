#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Local MLX image engine for Orvlet media tool routes (specs/mlx-image-families-row2628.md, contract orvlet.media-tool/1).

  orvlet_mlx_image.py --family FAMILY [--model-dir FOLDER] [--quantize 3|4|5|6|8] JOB_DIR

Runs on this Mac through MFLUX (MIT, MLX). The job folder holds request.json (prompt, count, settings: size,
steps, guidance, seed, quantizeBits, and for MOSS-Image colorDepth 8|16, ropeScaling none|linear|ntk and
ropeTrainedTokens); outputs go to out/ and the run metadata to report.json. Nothing is downloaded when
--model-dir names a folder; without one MFLUX fetches the family's repository into the Hugging Face cache.
Families: moss-image-sft, moss-image-base, flux3-image-klein, z-image-turbo, krea2, fibo2, anima, iris-3b, ming-image-design.
"""
import argparse
import hashlib
import json
import os
import re
import resource
import struct
import subprocess
import sys
import time
import zlib

CONTRACT = "orvlet.media-tool/1"
# family -> (mflux CLI, mflux --model name, label, licence, default steps)
FAMILIES = {
    "moss-image-sft": (None, "moss-image-sft", "OpenMOSS-Team/MOSS-Image-SFT", "Apache-2.0", 50),
    "moss-image-base": (None, "moss-image-base", "OpenMOSS-Team/MOSS-Image-Base", "Apache-2.0", 50),
    "flux3-image-klein": ("mflux-generate-flux3", "flux3-image-klein", "FLUX.3 Image Klein", "FLUX Kommunity (non-commercial; shown before download)", 16),
    "flux3-image-klein-base": ("mflux-generate-flux3", "flux3-image-klein-base", "FLUX.3 Image Klein Base", "FLUX Kommunity (non-commercial; shown before download)", 50),
    "z-image-turbo": ("mflux-generate-z-image-turbo", "z-image-turbo", "Tongyi-MAI/Z-Image-Turbo", "Apache-2.0", 9),
    "krea2": ("mflux-generate-krea2", "krea-2", "Krea 2 Turbo", "see the model folder's licence", 8),
    "fibo2": ("mflux-generate-fibo2", "fibo2", "Bria FIBO 2 (JSON captions)", "see the model folder's licence", 30),
    "anima": ("mflux-generate-anima", "anima-aesthetic", "Anima", "see the model folder's licence", 30),
    "iris-3b": ("mflux-generate-iris", "iris-3b", "Iris-3B", "see the model folder's licence", 8),
    "ming-image-design": ("mflux-generate-ming", "ming-image-design", "Ming-Image design", "see the model folder's licence", 30),
}


class ToolError(Exception):
    pass


def setting(request, name, kind, default, low=None, high=None):
    value = (request.get("settings") or {}).get(name, default)
    if value is None:
        return None
    if kind is int and (isinstance(value, bool) or not isinstance(value, (int, float)) or int(value) != value):
        raise ToolError(f"Setting {name} must be a whole number.")
    if kind is float and (isinstance(value, bool) or not isinstance(value, (int, float))):
        raise ToolError(f"Setting {name} must be a number.")
    if kind is str and not isinstance(value, str):
        raise ToolError(f"Setting {name} must be text.")
    value = kind(value)
    if (low is not None and value < low) or (high is not None and value > high):
        raise ToolError(f"Setting {name} must be between {low} and {high}.")
    return value


def write_png16(path, rgb01):
    """Writes a float RGB array (H, W, 3, values 0..1) as a 16-bit PNG using only zlib."""
    import numpy as np

    height, width, _ = rgb01.shape
    raw = (np.clip(rgb01, 0.0, 1.0) * 65535.0 + 0.5).astype(">u2").tobytes()
    stride = width * 6
    data = b"".join(b"\x00" + raw[row * stride:(row + 1) * stride] for row in range(height))

    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)

    with open(path, "wb") as handle:
        handle.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 16, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(data, 6)) + chunk(b"IEND", b""))


def rope_text_positions(text_length, trained, mode):
    """Text-axis positions for MOSS-Image's second rotary axis and the base multiplier (row 2692).

    `none` and prompts within `trained` tokens keep 0..n-1 and base x1. `linear` squeezes positions by
    trained/n (position interpolation); `ntk` keeps positions and raises the rotary base by
    (n/trained)^(d/(d-2)) with d the rotary width of one axis.
    """
    if mode == "none" or text_length <= trained:
        return 1.0, 1.0
    scale = text_length / trained
    if mode == "linear":
        return 1.0 / scale, 1.0
    return 1.0, scale ** (32.0 / 30.0)


MOSS_NAX_SAFE_TOKENS = 190
MOSS_MAX_TOKENS = 500


def guard_long_prompt(args, request):
    """Row 2692: on M5 the MLX Neural Accelerator kernels turn the MOSS text encoder's output into NaN from about 250 prompt tokens
    (a black image). With them switched off (MLX_METAL_GPU_ARCH=applegpu_g16s) prompts are clean to about 416 tokens and NaN again
    from about 559. A long prompt therefore re-runs this tool on the GPU path; a prompt over MOSS_MAX_TOKENS is refused."""
    if os.environ.get("MLX_METAL_GPU_ARCH") == "applegpu_g16s":
        return
    try:
        from transformers import AutoTokenizer

        tokenizer = AutoTokenizer.from_pretrained(os.path.join(args.model_dir, "tokenizer") if args.model_dir else "OpenMOSS-Team/MOSS-Image-SFT")
        tokens = len(tokenizer(request["prompt"])["input_ids"]) + 12  # chat template
    except Exception:
        tokens = len(request["prompt"].split()) * 4 // 3
    if tokens > MOSS_MAX_TOKENS:
        raise ToolError(f"This prompt is about {tokens} tokens; the MLX MOSS-Image port produces broken images above about {MOSS_MAX_TOKENS}. Shorten it.")
    if tokens > MOSS_NAX_SAFE_TOKENS and chip_info()["neuralAccelerators"]:
        print(f"long prompt ({tokens} tokens): re-running with the Neural Accelerator kernels off", file=sys.stderr)
        os.execve(sys.executable, [sys.executable, "-I", *sys.argv], {**os.environ, "MLX_METAL_GPU_ARCH": "applegpu_g16s", "ORVLET_LONG_PROMPT_GPU_PATH": str(tokens)})


def run_moss(args, request, out_dir, report, width, height, steps, seed, count, bits):
    import mlx.core as mx
    from mflux.models.moss_image import MOSSImage
    from mflux.models.moss_image.model.moss_image_transformer.moss_image_rope import MOSSImageRoPE
    from mflux.models.common.config.model_config import ModelConfig
    from mflux.utils.image_util import ImageUtil

    depth = setting(request, "colorDepth", int, 8, 8, 16)
    if depth not in (8, 16):
        raise ToolError("Setting colorDepth must be 8 or 16.")
    mode = setting(request, "ropeScaling", str, "none")
    if mode not in ("none", "linear", "ntk"):
        raise ToolError("Setting ropeScaling must be none, linear or ntk.")
    trained = setting(request, "ropeTrainedTokens", int, 1024, 64, 4096)
    guidance = setting(request, "guidance", float, 3.0, 0.0, 20.0)
    seen = {"tokens": 0, "scale": 1.0, "base": 1.0}
    guard_long_prompt(args, request)
    original_call = MOSSImageRoPE.__call__

    def scaled_call(self, h, w, text_length, dtype):
        pos_scale, base_scale = rope_text_positions(text_length, trained, mode)
        if text_length >= seen["tokens"]:  # the prompt branch; the empty negative branch is shorter
            seen["tokens"], seen["scale"], seen["base"] = text_length, pos_scale, base_scale
        if pos_scale == 1.0 and base_scale == 1.0:
            return original_call(self, h, w, text_length, dtype)
        bands = self._bands
        try:
            if base_scale != 1.0:
                self._bands = bands / (base_scale ** (mx.arange(bands.shape[0], dtype=mx.float32) / bands.shape[0]))
            hh = mx.repeat(mx.arange(h, dtype=mx.float32), w) - (h - 1) / 2
            ww = mx.tile(mx.arange(w, dtype=mx.float32), h) - (w - 1) / 2
            image = mx.stack([mx.zeros_like(hh), mx.full(hh.shape, text_length * pos_scale, dtype=mx.float32), hh, ww], axis=-1)
            index = mx.arange(text_length, dtype=mx.float32) * pos_scale
            zeros = mx.zeros_like(index)
            text = mx.stack([zeros, index, zeros, zeros], axis=-1)
            phase = mx.concatenate([image, text], axis=0)[..., None] * self._bands
            rope = mx.concatenate([mx.sin(phase), mx.cos(phase)], axis=-2)
            return rope.reshape(1, phase.shape[0], -1).astype(dtype)
        finally:
            self._bands = bands

    captured = {}
    original_to_image = ImageUtil.to_image

    def capture(decoded_latents, *a, **k):
        captured["decoded"] = decoded_latents
        return original_to_image(decoded_latents, *a, **k)

    MOSSImageRoPE.__call__ = scaled_call
    ImageUtil.to_image = staticmethod(capture)
    try:
        model_config = ModelConfig.moss_image_base() if args.family == "moss-image-base" else ModelConfig.moss_image_sft()
        model = MOSSImage(quantize=bits, model_path=args.model_dir, model_config=model_config)
        started = time.time()
        files = []
        for index in range(count):
            result = model.generate_image(seed=seed + index, prompt=request["prompt"], num_inference_steps=steps, height=height, width=width, guidance=guidance)
            name = os.path.join(out_dir, f"image-{index + 1}-seed-{seed + index}.png")
            if depth == 16:
                rgb = ((captured["decoded"][0] if captured["decoded"].ndim == 4 else captured["decoded"]).astype(mx.float32) / 2 + 0.5)
                rgb = mx.transpose(rgb, (1, 2, 0)) if rgb.shape[0] == 3 else rgb
                write_png16(name, __import__("numpy").array(rgb))
            else:
                result.image.save(name)
            files.append(os.path.basename(name))
    finally:
        MOSSImageRoPE.__call__ = original_call
        ImageUtil.to_image = original_to_image
    report.update({
        "colorDepth": depth,
        "ropeScaling": {"mode": mode, "trainedTokens": trained, "promptTokens": seen["tokens"], "textPositionScale": round(seen["scale"], 4), "baseScale": round(seen["base"], 4)},
        "longPromptGpuPath": os.environ.get("ORVLET_LONG_PROMPT_GPU_PATH"), "files": files, "guidance": guidance, "generateSeconds": round(time.time() - started, 2), "mlxPeakBytes": int(mx.get_peak_memory()),
    })


FLUX3_MAX_REFERENCES = 10
# Peak memory model for FLUX.3 Klein on MLX, fitted on measured runs (specs/mlx-image-families-row2628.md, "Fit check").
FIT_OUTPUT_BYTES_PER_PIXEL = 1500
FIT_REFERENCE_BYTES_PER_PIXEL = 500
FIT_OVERHEAD_BYTES = 300_000_000


def prompt_with_boxes(request):
    """FLUX.3 Image Klein reads bounding boxes as a JSON list appended to the prompt (0-1000 grid, [y0, x0, y1, x1])."""
    raw = (request.get("settings") or {}).get("boxes")
    prompt = request["prompt"]
    if raw is None:
        return prompt, 0
    try:
        boxes = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError as error:
        raise ToolError("Setting boxes must be JSON: a list of {id, desc, bbox}.") from error
    if not isinstance(boxes, list) or not 1 <= len(boxes) <= 32:
        raise ToolError("Setting boxes must list 1 to 32 boxes.")
    for box in boxes:
        bbox = box.get("bbox") if isinstance(box, dict) else None
        if not (isinstance(box.get("id"), str) and isinstance(box.get("desc"), str) and isinstance(bbox, list) and len(bbox) == 4 and all(isinstance(v, (int, float)) and 0 <= v <= 1000 for v in bbox) and bbox[0] < bbox[2] and bbox[1] < bbox[3]):
            raise ToolError("Each box needs id, desc and bbox [y0, x0, y1, x1] on a 0 to 1000 grid with y0<y1 and x0<x1.")
        if f"<{box['id']}>" not in prompt:
            raise ToolError(f"The prompt must mention <{box['id']}> where that box applies.")
    return prompt + " " + json.dumps(boxes), len(boxes)


def fit_check(args, width, height, references, bits, limit_gib=None):
    """Estimates peak MLX memory for this job against the GPU's recommended working set; refuses a job that cannot fit."""
    import mlx.core as mx

    weights = 0
    if args.model_dir:
        # The text encoder is evicted after the prompt is encoded, so only the transformer (and the VAE) stay resident.
        for base, _, names in os.walk(args.model_dir):
            if "text_encoder" in base:
                continue
            weights += sum(os.path.getsize(os.path.join(base, n)) for n in names if n.endswith(".safetensors"))
    if bits:
        weights = int(weights * bits / 16)
    estimate = weights + width * height * (FIT_OUTPUT_BYTES_PER_PIXEL + references * FIT_REFERENCE_BYTES_PER_PIXEL) + FIT_OVERHEAD_BYTES
    limit = int(mx.device_info().get("max_recommended_working_set_size", 0))
    if limit_gib:
        limit = min(limit, int(limit_gib * 2**30))
    return {"estimatedPeakBytes": estimate, "limitBytes": limit, "fits": estimate <= limit, "weightBytes": weights, "pixels": width * height, "references": references}


def run_cli(args, request, out_dir, report, width, height, steps, seed, count, bits):
    cli, model_name, *_ = FAMILIES[args.family]
    is_flux3 = args.family.startswith("flux3")
    inputs = []
    for relative in request.get("inputs") or []:
        path = os.path.realpath(os.path.join(args.job_dir, relative))
        if not path.startswith(os.path.realpath(args.job_dir) + os.sep) or not os.path.isfile(path):
            raise ToolError(f"Input {relative} is not a file in the job folder.")
        inputs.append(path)
    if inputs and not is_flux3:
        raise ToolError("This family has no edit mode; reference images are for FLUX.3 Image Klein.")
    if len(inputs) > FLUX3_MAX_REFERENCES:
        raise ToolError(f"FLUX.3 Image Klein takes at most {FLUX3_MAX_REFERENCES} reference images.")
    prompt, box_count = prompt_with_boxes(request) if is_flux3 else (request["prompt"], 0)
    if args.family == "fibo2" and prompt.lstrip().startswith("{"):
        # FIBO 2 is trained on structured JSON captions: an invalid one is refused here instead of rendering garbage.
        try:
            caption = json.loads(prompt)
        except ValueError as error:
            raise ToolError(f"The FIBO 2 caption is not valid JSON: {error}") from error
        if not isinstance(caption, dict) or "short_description" not in caption:
            raise ToolError("A FIBO 2 JSON caption is an object with at least short_description.")
        report["captionKeys"] = sorted(caption)
    if (request.get("settings") or {}).get("boxes") is not None and not is_flux3:
        raise ToolError("Bounding boxes are a FLUX.3 Image Klein feature.")
    if inputs:
        cli = "mflux-generate-flux3-edit"
    explicit_size = "size" in (request.get("settings") or {})
    if width * height > 16_800_000 or (inputs and width * height > 4_194_304):
        raise ToolError("FLUX.3 Image Klein makes up to 16.8 MP (4K), or 4 MP with reference images.")
    fit = fit_check(args, width, height, len(inputs), bits, setting(request, "memoryLimitGiB", float, None, 1, 512))
    report["fit"] = fit
    if not fit["fits"]:
        raise ToolError(f"This Mac cannot fit the job: about {fit['estimatedPeakBytes'] / 2**30:.1f} GiB needed, {fit['limitBytes'] / 2**30:.1f} GiB available to the GPU. Lower the size, the number of references or use fewer bits.")
    started = time.time()
    files = []
    peak_gb = 0.0
    for index in range(count):
        name = os.path.join(out_dir, f"image-{index + 1}-seed-{seed + index}.png")
        command = [os.path.join(os.environ.get("ORVLET_MFLUX_BIN_DIR") or os.path.dirname(sys.executable), cli), "--prompt", prompt, "--steps", str(steps), "--seed", str(seed + index), "--output", name]
        if inputs:
            command += ["--image-paths", *inputs]
        if not inputs or explicit_size:
            command += ["--width", str(width), "--height", str(height)]
        command += ["--model", args.model_dir, "--base-model", model_name] if args.model_dir else ["--model", model_name]
        if bits:
            command += ["--quantize", str(bits)]
        guidance = setting(request, "guidance", float, 4.0 if args.family.endswith("base") else None)
        if guidance is not None:
            command += ["--guidance", str(guidance)]
        run = subprocess.run(command, capture_output=True, text=True, env={**os.environ, "HF_HUB_DISABLE_TELEMETRY": "1"})
        if run.returncode != 0 or not os.path.isfile(name):
            raise ToolError(f"{cli} failed: {(run.stderr or run.stdout).strip()[-800:]}")
        files.append(os.path.basename(name))
        for found in re.findall(r"Peak MLX memory: ([0-9.]+) GB", run.stdout + run.stderr):
            peak_gb = max(peak_gb, float(found))
    report.update({"files": files, "mode": "edit" if inputs else "text-to-image", "references": len(inputs), "boxes": box_count, "generateSeconds": round(time.time() - started, 2), "mlxPeakBytes": int(peak_gb * 1e9) or resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss})


def chip_info():
    brand = subprocess.run(["sysctl", "-n", "machdep.cpu.brand_string"], capture_output=True, text=True).stdout.strip()
    memory = int(subprocess.run(["sysctl", "-n", "hw.memsize"], capture_output=True, text=True).stdout.strip() or 0)
    try:
        import mlx.core as mx

        arch = mx.device_info().get("architecture", "")
    except Exception:
        arch = ""
    # MLX selects its Neural Accelerator (NAX) kernels on Apple GPU generation 17 and later (M5).
    digits = "".join(ch for ch in arch.split("_")[-1] if ch.isdigit())
    return {"chip": brand, "memoryGiB": round(memory / 2**30), "gpuArchitecture": arch, "neuralAccelerators": int(digits or 0) >= 17, "mlxGpuArchOverride": os.environ.get("MLX_METAL_GPU_ARCH")}


def compare_gpu_path(request, args, report):
    """Row 2527: repeats the run with MLX's Neural Accelerator kernels switched off (MLX_METAL_GPU_ARCH=applegpu_g16s) and records the speedup."""
    import shutil
    import tempfile

    info = report["accelerator"]
    if not info["neuralAccelerators"] or os.environ.get("MLX_METAL_GPU_ARCH"):
        info["comparison"] = "not run: this Mac has no Neural Accelerators or the architecture is overridden"
        return
    clone = tempfile.mkdtemp(prefix="orvlet-gpu-path-")
    try:
        body = {**request, "settings": {k: v for k, v in (request.get("settings") or {}).items() if k != "compareGpuPath"}}
        json.dump(body, open(os.path.join(clone, "request.json"), "w"))
        command = [sys.executable, "-I", os.path.abspath(__file__), "--family", args.family]
        if args.model_dir:
            command += ["--model-dir", args.model_dir]
        if args.quantize:
            command += ["--quantize", str(args.quantize)]
        command.append(clone)
        run = subprocess.run(command, capture_output=True, text=True, env={**os.environ, "MLX_METAL_GPU_ARCH": "applegpu_g16s"})
        gpu = json.load(open(os.path.join(clone, "report.json")))
        if run.returncode != 0 or not gpu.get("ok"):
            info["comparison"] = f"GPU-path run failed: {(gpu.get('error') or run.stderr)[-300:]}"
            return
        na_seconds, gpu_seconds = report["generateSeconds"], gpu["generateSeconds"]
        info.update({"naPathSeconds": na_seconds, "gpuPathSeconds": gpu_seconds, "speedup": round(gpu_seconds / max(na_seconds, 1e-6), 2), "comparison": "same prompt, seed, size and steps"})
    finally:
        shutil.rmtree(clone, ignore_errors=True)


def folder_digest(root):
    digest = hashlib.sha256()
    for base, _, names in sorted(os.walk(root)):
        for name in sorted(names):
            if name.endswith((".safetensors", ".gguf")):
                path = os.path.join(base, name)
                digest.update(f"{os.path.relpath(path, root)}:{os.path.getsize(path)}\n".encode())
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("job_dir")
    parser.add_argument("--family", required=True, choices=sorted(FAMILIES))
    parser.add_argument("--model-dir")
    parser.add_argument("--quantize", type=int, choices=[3, 4, 5, 6, 8])
    args = parser.parse_args()
    args.job_dir = os.path.realpath(args.job_dir)
    job_dir = args.job_dir
    out_dir = os.path.join(job_dir, "out")
    os.makedirs(out_dir, exist_ok=True)
    _, _, label, licence, default_steps = FAMILIES[args.family]
    report = {"contract": CONTRACT, "kind": "image", "engine": "mflux (MLX)", "family": args.family, "model": label, "license": licence, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    try:
        with open(os.path.join(job_dir, "request.json"), encoding="utf-8") as handle:
            request = json.load(handle)
        if request.get("contract") != CONTRACT or not isinstance(request.get("prompt"), str) or not request["prompt"].strip():
            raise ToolError("request.json is not an orvlet.media-tool/1 request with a prompt.")
        size = setting(request, "size", str, "512x512")
        try:
            width, height = (int(part) for part in size.lower().split("x"))
        except ValueError as error:
            raise ToolError("Setting size looks like 512x512.") from error
        if width % 16 or height % 16 or not (256 <= width <= 4096 and 256 <= height <= 4096):
            raise ToolError("Image sides must be multiples of 16 between 256 and 4096.")
        steps = setting(request, "steps", int, default_steps, 1, 200)
        seed = setting(request, "seed", int, 0, 0, 2**31 - 1)
        count = int(request.get("count") or 1)
        bits = args.quantize or setting(request, "quantizeBits", int, 0, 0, 8) or None
        if bits not in (None, 3, 4, 5, 6, 8):
            raise ToolError("quantizeBits must be 3, 4, 5, 6 or 8.")
        report.update({"seed": seed, "steps": steps, "size": f"{width}x{height}", "count": count, "quantizeBits": bits})
        if args.model_dir:
            report["weights"] = folder_digest(args.model_dir)
        (run_moss if args.family.startswith("moss-image") else run_cli)(args, request, out_dir, report, width, height, steps, seed, count, bits)
        report["accelerator"] = chip_info()
        if (request.get("settings") or {}).get("compareGpuPath") is True:
            compare_gpu_path(request, args, report)
        report["ok"] = True
    except Exception as error:  # every failure leaves no output and says why
        message = str(error) if isinstance(error, ToolError) else f"{type(error).__name__}: {error}"
        report.update({"ok": False, "error": message[:2000]})
        for name in os.listdir(out_dir):
            os.remove(os.path.join(out_dir, name))
        print(message, file=sys.stderr)
        return 2 if isinstance(error, ToolError) else 1
    finally:
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with open(os.path.join(job_dir, "report.json"), "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
