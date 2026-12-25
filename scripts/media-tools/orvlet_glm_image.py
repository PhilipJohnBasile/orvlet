#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""GLM-Image (zai-org/GLM-Image, MIT) tool for Orvlet media tool routes (specs/media-tool-routes.md, contract orvlet.media-tool/1).

  orvlet_glm_image.py --model-dir GLM_IMAGE_FOLDER [--device mps|cpu] JOB_DIR

Runs the diffusers GlmImagePipeline (bf16, PyTorch MPS/CPU) offline with a socket network guard. settings: size (multiples
of 32, default 512x512), steps (default 30), seed, guidance, verifySeed (renders seed twice and records whether the PNG
pixels are identical). Supports deterministic seed propagation (seed + index) across count outputs and writes structured
progress and error reporting to report.json.
"""
import argparse
import hashlib
import ipaddress
import json
import math
import os
import random
import socket
import sys
import time

CONTRACT = "orvlet.media-tool/1"
MODEL = "zai-org/GLM-Image"
LICENSE = "MIT"
_GUARD_INSTALLED = False


class MediaToolValidationError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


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


def install_offline_guard():
    global _GUARD_INSTALLED
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_OPTIONS"):
        os.environ.pop(key, None)
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["DIFFUSERS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    if _GUARD_INSTALLED:
        return
    _GUARD_INSTALLED = True
    real_connect = socket.socket.connect
    real_connect_ex = socket.socket.connect_ex

    def is_loopback(address, family=socket.AF_UNSPEC):
        if family == getattr(socket, "AF_UNIX", -1) or isinstance(address, (str, bytes)):
            return True
        if not isinstance(address, tuple) or not address:
            return False
        return _is_loopback_host(address[0])

    def _audit(event, args):
        if event == "socket.connect":
            sock = args[0] if len(args) > 0 else None
            addr = args[1] if len(args) > 1 else None
            if sock is not None and getattr(sock, "family", None) == getattr(socket, "AF_UNIX", -1):
                return
            if not is_loopback(addr):
                raise RuntimeError(f"network-refused: media tools run offline only ({addr})")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise RuntimeError(f"network-refused: media tools run offline only ({host})")

    sys.addaudithook(_audit)

    def guarded_connect(self, address):
        if not is_loopback(address, getattr(self, "family", socket.AF_UNSPEC)):
            raise RuntimeError(f"network-refused: media tools run offline only ({address})")
        return real_connect(self, address)

    def guarded_connect_ex(self, address):
        if not is_loopback(address, getattr(self, "family", socket.AF_UNSPEC)):
            raise RuntimeError(f"network-refused: media tools run offline only ({address})")
        return real_connect_ex(self, address)

    socket.socket.connect = guarded_connect
    socket.socket.connect_ex = guarded_connect_ex


def parse_strict_int(value, name, minimum, maximum):
    if isinstance(value, bool):
        raise MediaToolValidationError("invalid-request", f"{name} must be an integer between {minimum} and {maximum}.")
    try:
        parsed = int(value)
    except (TypeError, ValueError) as exc:
        raise MediaToolValidationError("invalid-request", f"{name} must be an integer between {minimum} and {maximum}.") from exc
    if str(value).strip() != str(parsed) and not isinstance(value, int):
        raise MediaToolValidationError("invalid-request", f"{name} must be an integer between {minimum} and {maximum}.")
    if parsed < minimum or parsed > maximum:
        raise MediaToolValidationError("invalid-request", f"{name} must be between {minimum} and {maximum}.")
    return parsed


def parse_strict_float(value, name, minimum, maximum):
    if isinstance(value, bool):
        raise MediaToolValidationError("invalid-request", f"{name} must be a number between {minimum} and {maximum}.")
    try:
        parsed = float(value)
    except (TypeError, ValueError) as exc:
        raise MediaToolValidationError("invalid-request", f"{name} must be a number between {minimum} and {maximum}.") from exc
    if not math.isfinite(parsed) or parsed < minimum or parsed > maximum:
        raise MediaToolValidationError("invalid-request", f"{name} must be between {minimum} and {maximum}.")
    return parsed


def write_report(job_dir, report):
    with open(os.path.join(job_dir, "report.json"), "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)


def validate_request(job_dir, model_dir):
    if not os.path.isdir(model_dir):
        raise MediaToolValidationError("model-missing", f"the model folder does not exist: {model_dir}")
    req_path = os.path.join(job_dir, "request.json")
    if not os.path.isfile(req_path):
        raise MediaToolValidationError("invalid-request", "request.json is missing from the job folder.")
    with open(req_path, encoding="utf-8") as handle:
        request = json.load(handle)
    if not isinstance(request, dict) or request.get("contract") != CONTRACT:
        raise MediaToolValidationError("invalid-request", "request.json is not an orvlet.media-tool/1 request with a prompt.")
    modality = request.get("modality") or request.get("kind") or "image"
    if modality != "image":
        raise MediaToolValidationError("invalid-request", f"GLM-Image only supports image modality, got {modality}.")
    prompt = request.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt.strip()) > 4000:
        raise MediaToolValidationError("invalid-request", "request.json is not an orvlet.media-tool/1 request with a prompt.")
    inputs = request.get("inputs")
    if inputs is not None and (not isinstance(inputs, list) or len(inputs) > 0):
        raise MediaToolValidationError("invalid-request", "GLM-Image does not accept input assets.")
    count = parse_strict_int(request.get("count", 1), "count", 1, 8)
    settings = request.get("settings") or {}
    if not isinstance(settings, dict):
        raise MediaToolValidationError("invalid-request", "settings must be a JSON object.")
    raw_size = str(settings.get("size", "512x512")).strip().lower()
    parts = raw_size.split("x")
    if len(parts) != 2 or not parts[0].isdigit() or not parts[1].isdigit():
        raise MediaToolValidationError("invalid-request", "size must be multiples of 32 between 256 and 2048.")
    width, height = int(parts[0]), int(parts[1])
    if width % 32 or height % 32 or not (256 <= width <= 2048 and 256 <= height <= 2048):
        raise MediaToolValidationError("invalid-request", "size must be multiples of 32 between 256 and 2048.")
    steps = parse_strict_int(settings.get("steps", 30), "steps", 1, 200)
    seed = parse_strict_int(settings.get("seed", 0), "seed", 0, 2_147_483_647)
    guidance = parse_strict_float(settings["guidance"], "guidance", 0.0, 30.0) if "guidance" in settings else None
    verify_seed = settings.get("verifySeed") is True
    return {
        "prompt": prompt.strip(),
        "count": count,
        "width": width,
        "height": height,
        "steps": steps,
        "seed": seed,
        "guidance": guidance,
        "verify_seed": verify_seed,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--device", default="mps", choices=["mps", "cpu"])
    parser.add_argument("job_dir")
    args = parser.parse_args()
    job = os.path.realpath(args.job_dir)
    out_dir = os.path.join(job, "out")
    os.makedirs(out_dir, exist_ok=True)
    report = {
        "contract": CONTRACT,
        "kind": "image",
        "modality": "image",
        "routeId": "glm-image",
        "engine": "diffusers GlmImagePipeline (PyTorch MPS)",
        "model": MODEL,
        "license": LICENSE,
        "device": args.device,
        "offlineGuard": True,
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "progress": {"phase": "validating", "completedRenders": 0, "totalRenders": 0, "percent": 0},
    }
    code = 0
    try:
        install_offline_guard()
        spec = validate_request(job, os.path.realpath(args.model_dir))
        total_renders = spec["count"] + (1 if spec["verify_seed"] else 0)
        report["progress"] = {"phase": "loading", "completedRenders": 0, "totalRenders": total_renders, "percent": 5}
        write_report(job, report)

        import torch
        from diffusers import GlmImagePipeline

        started = time.time()
        pipe = GlmImagePipeline.from_pretrained(os.path.realpath(args.model_dir), torch_dtype=torch.bfloat16, local_files_only=True).to(args.device)
        report["loadSeconds"] = round(time.time() - started, 2)

        times, pixel_digests, png_digests, files, seeds = [], [], [], [], []
        verify_digests = []
        completed = 0
        for index in range(spec["count"]):
            render_seed = spec["seed"] + index
            seeds.append(render_seed)
            passes = 2 if (index == 0 and spec["verify_seed"]) else 1
            image = None
            for _ in range(passes):
                random.seed(render_seed)
                started = time.time()
                extra = {"guidance_scale": spec["guidance"]} if spec["guidance"] is not None else {}
                generator = torch.Generator(device="cpu").manual_seed(render_seed)
                image = pipe(
                    prompt=spec["prompt"],
                    height=spec["height"],
                    width=spec["width"],
                    num_inference_steps=spec["steps"],
                    generator=generator,
                    **extra,
                ).images[0]
                times.append(round(time.time() - started, 2))
                pixel_digest = hashlib.sha256(image.convert("RGB").tobytes()).hexdigest()
                pixel_digests.append(pixel_digest)
                if index == 0:
                    verify_digests.append(pixel_digest)
                completed += 1
                report["progress"] = {
                    "phase": "rendering",
                    "completedRenders": completed,
                    "totalRenders": total_renders,
                    "percent": min(99, int(round((completed / max(1, total_renders)) * 100))),
                }
                write_report(job, report)
            file_name = f"image-{index + 1}-seed-{render_seed}.png"
            out_path = os.path.join(out_dir, file_name)
            image.save(out_path)
            with open(out_path, "rb") as handle:
                png_digests.append(hashlib.sha256(handle.read()).hexdigest())
            files.append(file_name)

        report.update(
            {
                "seed": spec["seed"],
                "seeds": seeds,
                "steps": spec["steps"],
                "size": f"{spec['width']}x{spec['height']}",
                "count": spec["count"],
                "files": files,
                "secondsPerImage": times,
                "generateSeconds": round(sum(times), 2),
                "pixelSha256": pixel_digests,
                "pngSha256": png_digests,
                "seedReproducible": (len(set(verify_digests)) == 1) if spec["verify_seed"] else None,
                "progress": {"phase": "completed", "completedRenders": completed, "totalRenders": total_renders, "percent": 100},
                "ok": True,
            }
        )
    except Exception as error:
        for name in os.listdir(out_dir):
            try:
                os.remove(os.path.join(out_dir, name))
            except OSError:
                pass
        error_code = getattr(error, "code", "network-refused" if "network-refused" in str(error) else "render-failed")
        report.update(
            {
                "ok": False,
                "errorCode": error_code,
                "error": f"{type(error).__name__}: {error}"[:1500],
                "progress": {**report.get("progress", {}), "phase": "failed"},
            }
        )
        print(report["error"], file=sys.stderr)
        code = 1
    finally:
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        write_report(job, report)
    return code


if __name__ == "__main__":
    sys.exit(main())
