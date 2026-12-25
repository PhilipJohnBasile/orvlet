# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Managed offline speridlabs/idol Image-to-3D Gaussian (.splat / .ply) worker (row 2716)."""
import argparse
import hashlib
import importlib.util
import ipaddress
import json
import math
import os
import socket
import struct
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

IDOL_MODEL_ID = "speridlabs/idol"
REQUIRED_IDOL_FILES = (
    "config.json",
    "birefnet.safetensors",
    "decoder.safetensors",
    "decoder_gs.safetensors",
    "denoiser.safetensors",
)
OPTIONAL_GEOMETRY_MODULES = ("pytorch3d", "gsplat")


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
                raise PermissionError(f"network-refused: IDOL worker runs offline only ({addr})")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError(f"network-refused: DNS refused in offline mode ({host})")

    sys.addaudithook(_audit)
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def _guarded_connect(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError(f"network-refused: IDOL worker runs offline only ({address})")
        return orig_connect(self, address)

    def _guarded_connect_ex(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError(f"network-refused: IDOL worker runs offline only ({address})")
        return orig_connect_ex(self, address)

    socket.socket.connect = _guarded_connect
    socket.socket.connect_ex = _guarded_connect_ex


def emit(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def fail(code, message, extra=None, exit_code=2):
    payload = {"event": "error", "ok": False, "errorCode": code, "message": message}
    if extra:
        payload.update(extra)
    emit(payload)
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


def check_idol_checkpoint(model_dir):
    if not os.path.isdir(model_dir):
        fail("missing-idol-weights", f"IDOL model directory does not exist: {model_dir}")
    missing = [name for name in REQUIRED_IDOL_FILES if not os.path.isfile(os.path.join(model_dir, name))]
    if missing:
        fail(
            "missing-idol-weights",
            f"IDOL checkpoint missing required file(s): {', '.join(missing)}",
            {"missingFiles": missing},
        )
    with open(os.path.join(model_dir, "config.json"), "r", encoding="utf-8") as f:
        config = json.load(f)
    return config


def resolve_local_encoders(config, dinov3_dir, flux2_dir):
    missing_encoders = []
    encoders = config.get("image_encoders") or {}
    dinov3_id = encoders.get("dinov3")
    if dinov3_id and not (dinov3_dir and os.path.isdir(dinov3_dir)):
        hub_cache = os.environ.get("HF_HUB_CACHE") or os.path.join(os.environ.get("HF_HOME", os.path.expanduser("~/.cache/huggingface")), "hub")
        cache_snapshots = os.path.join(hub_cache, f"models--{str(dinov3_id).replace('/', '--')}", "snapshots")
        if not os.path.isdir(cache_snapshots):
            missing_encoders.append(str(dinov3_id))
    flux_id = encoders.get("flux2_vae")
    if flux2_dir and not os.path.isdir(flux2_dir):
        missing_encoders.append(str(flux_id or flux2_dir))
    return missing_encoders


def serialize_binary_splat(gaussians):
    """Write standard 32-byte per-Gaussian .splat records (xyz float32, scale float32, rgba uint8, rot uint8)."""
    buf = bytearray()
    for g in gaussians:
        x, y, z = [float(v) for v in g["xyz"]]
        sx, sy, sz = [max(1e-7, float(v)) for v in g["scale"]]
        r, gr, b, a = [max(0, min(255, int(round(c)))) for c in g["rgba"]]
        rw, rx, ry, rz = [max(0, min(255, int(round(q)))) for q in g["rot_u8"]]
        buf.extend(struct.pack("<ffffffBBBBBBBB", x, y, z, sx, sy, sz, r, gr, b, a, rw, rx, ry, rz))
    return bytes(buf)


def serialize_binary_ply(gaussians):
    """Write standard binary_little_endian 1.0 3DGS .ply matching @orvlet/shared/splat-ply."""
    sh_c0 = 0.28209479177387814
    props = (
        "x", "y", "z", "nx", "ny", "nz",
        "f_dc_0", "f_dc_1", "f_dc_2", "opacity",
        "scale_0", "scale_1", "scale_2",
        "rot_0", "rot_1", "rot_2", "rot_3",
    )
    header_lines = [
        "ply",
        "format binary_little_endian 1.0",
        f"element vertex {len(gaussians)}",
        *[f"property float {p}" for p in props],
        "end_header",
    ]
    header = ("\n".join(header_lines) + "\n").encode("ascii")
    body = bytearray()
    for g in gaussians:
        x, y, z = [float(v) for v in g["xyz"]]
        r, gr, b, a = [float(v) / 255.0 for v in g["rgba"]]
        fdc0 = (r - 0.5) / sh_c0
        fdc1 = (gr - 0.5) / sh_c0
        fdc2 = (b - 0.5) / sh_c0
        alpha = max(1e-4, min(1.0 - 1e-4, a))
        logit_op = math.log(alpha / (1.0 - alpha))
        sx, sy, sz = [math.log(max(1e-6, float(v))) for v in g["scale"]]
        rw, rx, ry, rz = [float(v) for v in g["rot_f"]]
        body.extend(
            struct.pack(
                "<17f",
                x, y, z, 0.0, 0.0, 0.0,
                fdc0, fdc1, fdc2, logit_op,
                sx, sy, sz, rw, rx, ry, rz,
            )
        )
    return header + bytes(body)


def compute_bounds(gaussians):
    xs = [float(g["xyz"][0]) for g in gaussians]
    ys = [float(g["xyz"][1]) for g in gaussians]
    zs = [float(g["xyz"][2]) for g in gaussians]
    return {
        "min": [round(min(xs), 6), round(min(ys), 6), round(min(zs), 6)],
        "max": [round(max(xs), 6), round(max(ys), 6), round(max(zs), 6)],
    }


def run_idol_backend(config, model_dir, input_image, seed, steps, dinov3_dir, flux2_dir):
    # Support a local injected IDOL inference module in the venv/PYTHONPATH without bypassing
    # missing-dependency checks when optional geometry packages (pytorch3d / gsplat) are absent.
    if importlib.util.find_spec("idol_runtime") is not None:
        import idol_runtime

        return idol_runtime.reconstruct(
            model_dir=model_dir,
            input_image=input_image,
            config=config,
            seed=seed,
            steps=steps,
            dinov3_dir=dinov3_dir,
            flux2_dir=flux2_dir,
            local_files_only=True,
        )

    missing_deps = [pkg for pkg in ("torch", "safetensors", "numpy", "PIL", *OPTIONAL_GEOMETRY_MODULES) if importlib.util.find_spec(pkg) is None]
    missing_encoders = resolve_local_encoders(config, dinov3_dir, flux2_dir)
    if missing_deps or missing_encoders:
        details = []
        if missing_deps:
            details.append(f"Missing Python package(s): {', '.join(missing_deps)}")
        if missing_encoders:
            details.append(f"Missing local encoder(s): {', '.join(missing_encoders)}")
        fail(
            "missing-dependency",
            f"IDOL offline 3D Gaussian inference cannot run cleanly: {'; '.join(details)}.",
            {"missingDependencies": missing_deps, "missingEncoders": missing_encoders},
            exit_code=3,
        )

    fail(
        "idol-runtime-not-installed",
        "Checkpoint weights and geometry modules were found, but no local IDOL reconstruction module (idol_runtime) is installed in this Python environment.",
        {"missingDependencies": ["idol_runtime"], "missingEncoders": []},
        exit_code=3,
    )


def parse_args():
    parser = argparse.ArgumentParser(prog="orvlet_idol_splat_worker.py")
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--input-image", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--format", default="splat", choices=["splat", "ply"])
    parser.add_argument("--allowed-root", default=None)
    parser.add_argument("--dinov3-dir", default=None)
    parser.add_argument("--flux2-dir", default=None)
    parser.add_argument("--steps", type=int, default=50)
    parser.add_argument("--seed", type=int, default=0)
    return parser.parse_args()


def main():
    install_offline_guard()
    args = parse_args()

    input_path = check_contained_path(args.input_image, args.allowed_root, "inputImagePath")
    output_path = check_contained_path(args.output, args.allowed_root, "outputPath")
    if not os.path.isfile(input_path):
        fail("missing-input-image", f"Input image not found: {input_path}")
    if not output_path.lower().endswith(f".{args.format}"):
        fail("invalid-output-extension", f"Output path must end with .{args.format}: {output_path}")

    model_dir = os.path.realpath(args.model_dir)
    config = check_idol_checkpoint(model_dir)
    emit({"event": "loading", "modelId": IDOL_MODEL_ID, "modelDir": model_dir, "localFilesOnly": True})

    gaussians = run_idol_backend(config, model_dir, input_path, args.seed, args.steps, args.dinov3_dir, args.flux2_dir)
    if not gaussians:
        fail("empty-reconstruction", "IDOL returned zero 3D Gaussians.")

    payload = serialize_binary_splat(gaussians) if args.format == "splat" else serialize_binary_ply(gaussians)
    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    tmp_out = f"{output_path}.tmp.{os.getpid()}.{args.format}"
    try:
        with open(tmp_out, "wb") as f:
            f.write(payload)
        os.replace(tmp_out, output_path)
    finally:
        if os.path.exists(tmp_out):
            try:
                os.unlink(tmp_out)
            except OSError:
                pass

    bounds = compute_bounds(gaussians)
    emit({
        "event": "done",
        "ok": True,
        "outputPath": output_path,
        "format": args.format,
        "gaussianCount": len(gaussians),
        "bounds": bounds,
        "modelId": IDOL_MODEL_ID,
        "sha256": sha256_file(output_path),
    })


if __name__ == "__main__":
    main()
