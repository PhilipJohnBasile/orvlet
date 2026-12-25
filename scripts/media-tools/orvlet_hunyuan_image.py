#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""HunyuanImage 3.0 (Tencent Hunyuan Community License) tool for Orvlet media tool routes
(specs/media-tool-routes.md, contract orvlet.media-tool/1).

  orvlet_hunyuan_image.py --runner-dir HYMLX_CHECKOUT --model-dir HYMLX_MODEL_FOLDER JOB_DIR

Runs the third-party hymlx (MIT) `tools/dream.py` offline on an MLX model folder with a socket network guard and offline
Hugging Face environment variables. settings: size (multiples of 16, default 1024x1024), steps (default 14), seed, guidance
(2.5), shift (3.0), systemPrompt (en_unified), noCot (true: skip prompt expansion), cfgSteps, verifySeed (renders seed twice
and records whether the PNG bytes are identical). Supports deterministic seed propagation (seed + index) across count outputs
and writes structured progress and error reporting to report.json.
"""
import argparse
import hashlib
import ipaddress
import json
import math
import os
import socket
import subprocess
import sys
import time

CONTRACT = "orvlet.media-tool/1"
MODEL = "tencent/HunyuanImage-3.0"
LICENSE = "Tencent Hunyuan Community License (https://github.com/Tencent-Hunyuan/HunyuanImage-3.0/blob/main/LICENSE)"
_PROXY_AND_RUNTIME_KEYS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_OPTIONS")
_GUARD_INSTALLED = False

DREAM_BOOTSTRAP = (
    "import ipaddress, os, runpy, socket, sys\n"
    "for _k in ('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy','NODE_OPTIONS'):\n"
    "    os.environ.pop(_k, None)\n"
    "os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', DIFFUSERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1')\n"
    "def _loop(h):\n"
    "    if not isinstance(h, str) or not h:\n"
    "        return False\n"
    "    c = h.strip().lower().split('%', 1)[0]\n"
    "    if c in ('localhost', 'localhost.localdomain'):\n"
    "        return True\n"
    "    try:\n"
    "        a = ipaddress.ip_address(c)\n"
    "        return a.ipv4_mapped.is_loopback if getattr(a, 'ipv4_mapped', None) else a.is_loopback\n"
    "    except ValueError:\n"
    "        return False\n"
    "def _ok(addr, fam=socket.AF_UNSPEC):\n"
    "    if fam == getattr(socket, 'AF_UNIX', -1) or isinstance(addr, (str, bytes)):\n"
    "        return True\n"
    "    return isinstance(addr, tuple) and bool(addr) and _loop(addr[0])\n"
    "def _hook(ev, a):\n"
    "    if ev == 'socket.connect':\n"
    "        sk = a[0] if len(a) > 0 else None\n"
    "        ad = a[1] if len(a) > 1 else None\n"
    "        if sk is not None and getattr(sk, 'family', None) == getattr(socket, 'AF_UNIX', -1):\n"
    "            return\n"
    "        if not _ok(ad):\n"
    "            raise RuntimeError('network-refused: media tools run offline only')\n"
    "    elif ev == 'socket.getaddrinfo' and a and a[0] is not None and not _loop(str(a[0])):\n"
    "        raise RuntimeError('network-refused: media tools run offline only')\n"
    "sys.addaudithook(_hook)\n"
    "_oc, _ox = socket.socket.connect, socket.socket.connect_ex\n"
    "def _gc(s, a):\n"
    "    if not _ok(a, getattr(s, 'family', socket.AF_UNSPEC)):\n"
    "        raise RuntimeError('network-refused: media tools run offline only')\n"
    "    return _oc(s, a)\n"
    "def _gx(s, a):\n"
    "    if not _ok(a, getattr(s, 'family', socket.AF_UNSPEC)):\n"
    "        raise RuntimeError('network-refused: media tools run offline only')\n"
    "    return _ox(s, a)\n"
    "socket.socket.connect, socket.socket.connect_ex = _gc, _gx\n"
    "_target = sys.argv[1]\n"
    "sys.argv = [_target] + sys.argv[2:]\n"
    "_d = os.path.dirname(os.path.abspath(_target))\n"
    "_r = os.path.dirname(_d)\n"
    "for _p in (_d, _r):\n"
    "    if _p not in sys.path:\n"
    "        sys.path.insert(0, _p)\n"
    "runpy.run_path(_target, run_name='__main__')\n"
)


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
    for key in _PROXY_AND_RUNTIME_KEYS:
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


def render(parser_args):
    child_env = {
        key: value
        for key, value in os.environ.items()
        if key not in _PROXY_AND_RUNTIME_KEYS
    }
    child_env.update(
        {
            "HF_HUB_OFFLINE": "1",
            "TRANSFORMERS_OFFLINE": "1",
            "DIFFUSERS_OFFLINE": "1",
            "HF_HUB_DISABLE_TELEMETRY": "1",
        }
    )
    try:
        raw_timeout = int(os.environ.get("ORVLET_MEDIA_TIMEOUT_SECONDS", "1800"))
        timeout_s = raw_timeout if raw_timeout > 0 else 1800
    except ValueError:
        timeout_s = 1800
    return subprocess.run(parser_args, capture_output=True, text=True, env=child_env, timeout=timeout_s)


def validate_request(job_dir, runner_dir, model_dir):
    dream = os.path.join(runner_dir, "tools", "dream.py")
    if not os.path.isfile(dream):
        raise MediaToolValidationError("runner-missing", f"the hymlx runner has no tools/dream.py: {runner_dir}")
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
        raise MediaToolValidationError("invalid-request", f"HunyuanImage 3.0 only supports image modality, got {modality}.")
    prompt = request.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt.strip()) > 4000:
        raise MediaToolValidationError("invalid-request", "request.json is not an orvlet.media-tool/1 request with a prompt.")
    inputs = request.get("inputs")
    if inputs is not None and (not isinstance(inputs, list) or len(inputs) > 0):
        raise MediaToolValidationError("invalid-request", "HunyuanImage 3.0 does not accept input assets.")
    count = parse_strict_int(request.get("count", 1), "count", 1, 8)
    settings = request.get("settings") or {}
    if not isinstance(settings, dict):
        raise MediaToolValidationError("invalid-request", "settings must be a JSON object.")
    raw_size = str(settings.get("size", "1024x1024")).strip().lower()
    parts = raw_size.split("x")
    if len(parts) != 2 or not parts[0].isdigit() or not parts[1].isdigit():
        raise MediaToolValidationError("invalid-request", "size must be multiples of 16 between 256 and 2048.")
    width, height = int(parts[0]), int(parts[1])
    if width % 16 or height % 16 or not (256 <= width <= 2048 and 256 <= height <= 2048):
        raise MediaToolValidationError("invalid-request", "size must be multiples of 16 between 256 and 2048.")
    steps = parse_strict_int(settings.get("steps", 14), "steps", 1, 200)
    seed = parse_strict_int(settings.get("seed", 0), "seed", 0, 2_147_483_647)
    guidance = parse_strict_float(settings.get("guidance", 2.5), "guidance", 0.0, 30.0)
    shift = parse_strict_float(settings.get("shift", 3.0), "shift", 0.1, 20.0)
    system_prompt = str(settings.get("systemPrompt", "en_unified")).strip()
    if not system_prompt or "\x00" in system_prompt or "\n" in system_prompt or "\r" in system_prompt:
        raise MediaToolValidationError("invalid-request", "systemPrompt must be a single-line non-empty string.")
    no_cot = settings.get("noCot", True) is not False
    cfg_steps = parse_strict_int(settings["cfgSteps"], "cfgSteps", 0, steps) if settings.get("cfgSteps") is not None else None
    verify_seed = settings.get("verifySeed") is True
    return {
        "dream": dream,
        "prompt": prompt.strip(),
        "count": count,
        "width": width,
        "height": height,
        "steps": steps,
        "seed": seed,
        "guidance": guidance,
        "shift": shift,
        "system_prompt": system_prompt,
        "no_cot": no_cot,
        "cfg_steps": cfg_steps,
        "verify_seed": verify_seed,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--runner-dir", required=True)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("job_dir")
    args = parser.parse_args()
    job = os.path.realpath(args.job_dir)
    out_dir = os.path.join(job, "out")
    os.makedirs(out_dir, exist_ok=True)
    report = {
        "contract": CONTRACT,
        "kind": "image",
        "modality": "image",
        "routeId": "hunyuan-image",
        "engine": "hymlx tools/dream.py (MLX)",
        "model": MODEL,
        "license": LICENSE,
        "offlineGuard": True,
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "progress": {"phase": "validating", "completedRenders": 0, "totalRenders": 0, "percent": 0},
    }
    code = 0
    try:
        install_offline_guard()
        spec = validate_request(job, os.path.realpath(args.runner_dir), os.path.realpath(args.model_dir))
        total_renders = spec["count"] + (1 if spec["verify_seed"] else 0)
        report["progress"] = {"phase": "rendering", "completedRenders": 0, "totalRenders": total_renders, "percent": 5}
        write_report(job, report)

        seconds, digests, files, seeds = [], [], [], []
        verify_digests = []
        completed = 0
        for index in range(spec["count"]):
            render_seed = spec["seed"] + index
            seeds.append(render_seed)
            passes = 2 if (index == 0 and spec["verify_seed"]) else 1
            for pass_index in range(passes):
                name = (
                    f"image-{index + 1}-seed-{render_seed}"
                    if pass_index == 0
                    else f"image-verify-{index + 1}-seed-{render_seed}"
                )
                model_dir_real = os.path.realpath(args.model_dir)
                command = [
                    sys.executable,
                    "-I",
                    "-c",
                    DREAM_BOOTSTRAP,
                    spec["dream"],
                    spec["prompt"],
                    "--model",
                    model_dir_real,
                    "--outdir",
                    out_dir,
                    "--names",
                    name,
                    "--size",
                    f"{spec['width']}x{spec['height']}",
                    "--steps",
                    str(spec["steps"]),
                    "--guidance",
                    str(spec["guidance"]),
                    "--shift",
                    str(spec["shift"]),
                    "--seed",
                    str(render_seed),
                    "--system-prompt",
                    spec["system_prompt"],
                ]
                if spec["no_cot"]:
                    command.append("--no-cot")
                if spec["cfg_steps"] is not None:
                    command += ["--cfg-steps", str(spec["cfg_steps"])]
                started = time.time()
                run = render(command)
                seconds.append(round(time.time() - started, 2))
                image = os.path.join(out_dir, f"{name}.png")
                if run.returncode != 0 or not os.path.isfile(image):
                    report["command"] = command
                    report["stdoutTail"] = (run.stdout or "")[-1500:]
                    report["stderrTail"] = (run.stderr or "")[-1500:]
                    raise RuntimeError(f"hymlx dream.py failed with exit {run.returncode}: {(run.stderr or run.stdout or '')[-600:]}")
                with open(image, "rb") as handle:
                    digest = hashlib.sha256(handle.read()).hexdigest()
                digests.append(digest)
                if index == 0:
                    verify_digests.append(digest)
                if pass_index > 0:
                    os.remove(image)
                else:
                    files.append(f"{name}.png")
                completed += 1
                report["progress"] = {
                    "phase": "rendering",
                    "completedRenders": completed,
                    "totalRenders": total_renders,
                    "percent": min(99, int(round((completed / max(1, total_renders)) * 100))),
                }
                write_report(job, report)

        report.update(
            {
                "seed": spec["seed"],
                "seeds": seeds,
                "steps": spec["steps"],
                "size": f"{spec['width']}x{spec['height']}",
                "count": spec["count"],
                "files": files,
                "guidance": spec["guidance"],
                "shift": spec["shift"],
                "noCot": spec["no_cot"],
                "secondsPerImage": seconds,
                "generateSeconds": round(sum(seconds), 2),
                "pngSha256": digests,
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
