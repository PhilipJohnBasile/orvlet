# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Offline FLUX.2 Klein reference-image and img2img edit worker (specs/media-tool-routes.md)."""
import argparse
import hashlib
import inspect
import ipaddress
import json
import os
import shutil
import socket
import sys
from pathlib import Path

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

EDIT_CAPABLE_PIPELINES = {
    "Flux2KleinPipeline",
    "FluxKontextPipeline",
    "FluxControlNetPipeline",
    "FluxImg2ImgPipeline",
    "FluxInpaintPipeline",
    "StableDiffusionImg2ImgPipeline",
    "StableDiffusionInpaintPipeline",
    "StableDiffusionXLImg2ImgPipeline",
    "StableDiffusionXLInpaintPipeline",
    "QwenImageEditPipeline",
    "QwenImageEditPlusPipeline",
}

TEXT_ONLY_PIPELINES = {
    "StableDiffusionPipeline",
    "StableDiffusionXLPipeline",
    "FluxPipeline",
    "ZImagePipeline",
    "SanaPipeline",
}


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
                raise PermissionError(f"network-refused: FLUX.2 Klein worker runs offline only ({addr})")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError(f"network-refused: DNS lookup refused in offline mode ({host})")

    sys.addaudithook(_audit)
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def _guarded_connect(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError(f"network-refused: FLUX.2 Klein worker runs offline only ({address})")
        return orig_connect(self, address)

    def _guarded_connect_ex(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError(f"network-refused: FLUX.2 Klein worker runs offline only ({address})")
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


def read_model_index(model_dir):
    index_path = os.path.join(model_dir, "model_index.json")
    if not os.path.isfile(index_path):
        fail("invalid-model-dir", f"Model directory lacks model_index.json: {model_dir}")
    try:
        with open(index_path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception as exc:
        fail("invalid-model-index", f"Unreadable model_index.json in {model_dir}: {exc}")


def check_model_edit_support(model_index, has_references):
    class_name = str(model_index.get("_class_name") or "").strip()
    if not class_name:
        fail("edit-unsupported-by-model", "model_index.json does not specify _class_name.")
    if not has_references:
        return class_name
    explicit_support = model_index.get("supports_reference_edit")
    if explicit_support is False or (class_name in TEXT_ONLY_PIPELINES and explicit_support is not True):
        fail(
            "edit-unsupported-by-model",
            f"Model pipeline '{class_name}' is text-to-image only and does not support reference-image editing.",
        )
    if explicit_support is True or class_name in EDIT_CAPABLE_PIPELINES:
        return class_name
    fail(
        "edit-unsupported-by-model",
        f"Model pipeline '{class_name}' does not advertise reference-image or img2img edit support.",
    )


def load_diffusers_pipeline(model_dir, class_name, device):
    import diffusers
    import torch

    pipeline_cls = getattr(diffusers, class_name, None)
    if pipeline_cls is None:
        fail("unsupported-pipeline-class", f"Installed diffusers does not provide pipeline '{class_name}'.")
    dtype = torch.bfloat16 if device != "cpu" else torch.float32
    try:
        pipe = pipeline_cls.from_pretrained(model_dir, torch_dtype=dtype, local_files_only=True)
    except TypeError:
        pipe = pipeline_cls.from_pretrained(model_dir, local_files_only=True)
    if hasattr(pipe, "to"):
        pipe = pipe.to(device)
    return pipe


def resolve_device(requested):
    if requested != "auto":
        return requested
    import torch

    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


def unpack_packed_latents_if_needed(latents, width, height, vae_scale):
    if hasattr(latents, "ndim") and latents.ndim == 3:
        h_lat = int(height) // (int(vae_scale) * 2)
        w_lat = int(width) // (int(vae_scale) * 2)
        if latents.shape[1] == h_lat * w_lat:
            return latents.permute(0, 2, 1).reshape(latents.shape[0], latents.shape[2], h_lat, w_lat).contiguous()
    return latents


def composite_masked_edit(edited_image, source_image, mask_image, strength=1.0, pipeline_accepts_strength=False):
    from PIL import Image

    source_rgb = source_image.convert("RGB")
    if source_rgb.size != edited_image.size:
        source_rgb = source_rgb.resize(edited_image.size, Image.Resampling.LANCZOS)
    mask_l = mask_image.convert("L")
    if mask_l.size != edited_image.size:
        mask_l = mask_l.resize(edited_image.size, Image.Resampling.NEAREST)
    if not pipeline_accepts_strength and strength < 1.0:
        mask_l = mask_l.point(lambda v: 0 if v == 0 else max(1, min(255, int(round(v * strength)))))
    return Image.composite(edited_image, source_rgb, mask_l)


def parse_args():
    parser = argparse.ArgumentParser(prog="orvlet_flux2_klein_edit.py")
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--allowed-root", default=None)
    parser.add_argument("--reference-image", action="append", default=[])
    parser.add_argument("--mask-path", default=None)
    parser.add_argument("--strength", type=float, default=0.75)
    parser.add_argument("--guidance", type=float, default=4.0)
    parser.add_argument("--steps", type=int, default=4)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--width", type=int, default=1024)
    parser.add_argument("--height", type=int, default=1024)
    parser.add_argument("--device", default="auto", choices=["auto", "mps", "cuda", "cpu"])
    parser.add_argument("--step-cache-dir", default=None)
    parser.add_argument("--step-cache-key", default=None)
    return parser.parse_args()


def main():
    install_offline_guard()
    args = parse_args()

    if not args.prompt.strip():
        fail("invalid-prompt", "Prompt must be non-empty.")
    if not (0.0 < args.strength <= 1.0):
        fail("invalid-strength", f"Strength must be in (0, 1]; got {args.strength}.")
    if not (0.0 <= args.guidance <= 20.0):
        fail("invalid-guidance", f"Guidance scale must be in [0, 20]; got {args.guidance}.")
    if not (1 <= args.steps <= 200):
        fail("invalid-steps", f"Steps must be in [1, 200]; got {args.steps}.")
    if not (0 <= args.seed <= 2147483647):
        fail("invalid-seed", f"Seed must be in [0, 2147483647]; got {args.seed}.")
    if args.width < 64 or args.height < 64 or args.width > 2048 or args.height > 2048:
        fail("invalid-dimensions", "Width and height must be between 64 and 2048.")
    if args.width % 16 != 0 or args.height % 16 != 0:
        fail("invalid-dimensions", "Width and height must be multiples of 16.")

    model_dir = os.path.realpath(args.model_dir)
    if not os.path.isdir(model_dir):
        fail("invalid-model-dir", f"Model directory does not exist: {args.model_dir}")

    output_path = check_contained_path(args.output, args.allowed_root, "outputPath")
    refs = [check_contained_path(ref, args.allowed_root, f"referenceImage[{i}]") for i, ref in enumerate(args.reference_image)]
    for ref in refs:
        if not os.path.isfile(ref):
            fail("missing-reference-image", f"Reference image not found: {ref}")

    mask_path = None
    if args.mask_path:
        mask_path = check_contained_path(args.mask_path, args.allowed_root, "maskPath")
        if not os.path.isfile(mask_path):
            fail("missing-mask-image", f"Mask image not found: {mask_path}")

    model_index = read_model_index(model_dir)
    class_name = check_model_edit_support(model_index, len(refs) > 0)

    from PIL import Image
    import torch

    device = resolve_device(args.device)
    emit({"event": "loading", "modelDir": model_dir, "modelClass": class_name, "device": device, "localFilesOnly": True})
    pipe = load_diffusers_pipeline(model_dir, class_name, device)

    sig_params = inspect.signature(pipe.__call__).parameters
    accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig_params.values())
    if refs and not accepts_var_kw and "image" not in sig_params and "reference_images" not in sig_params:
        fail(
            "edit-unsupported-by-model",
            f"Loaded pipeline '{class_name}' call signature does not accept reference image inputs.",
        )

    pil_refs = [Image.open(p).convert("RGB") for p in refs]
    pil_mask = Image.open(mask_path).convert("L") if mask_path else None

    call_kwargs = {
        "prompt": args.prompt,
        "height": args.height,
        "width": args.width,
        "num_inference_steps": args.steps,
    }
    if "guidance_scale" in sig_params or accepts_var_kw:
        call_kwargs["guidance_scale"] = args.guidance
    if "generator" in sig_params or accepts_var_kw:
        call_kwargs["generator"] = torch.Generator(device="cpu").manual_seed(args.seed)
    if pil_refs:
        if "image" in sig_params or accepts_var_kw:
            call_kwargs["image"] = pil_refs if len(pil_refs) > 1 else pil_refs[0]
        elif "reference_images" in sig_params:
            call_kwargs["reference_images"] = pil_refs
    if pil_mask is not None and ("mask_image" in sig_params or accepts_var_kw):
        call_kwargs["mask_image"] = pil_mask
    if "strength" in sig_params and pil_refs:
        call_kwargs["strength"] = args.strength

    cache_hit = False
    resumed_from_step = 0
    vae_scale = int(getattr(pipe, "vae_scale_factor", 8))
    if args.step_cache_dir and args.step_cache_key:
        cache_file = os.path.join(os.path.realpath(args.step_cache_dir), f"{args.step_cache_key}.latents.pt")
        if os.path.isfile(cache_file) and ("latents" in sig_params or accepts_var_kw):
            cached = torch.load(cache_file, map_location="cpu", weights_only=True)
            if isinstance(cached, dict) and "latents" in cached:
                lat = unpack_packed_latents_if_needed(cached["latents"], args.width, args.height, vae_scale)
                if hasattr(lat, "to"):
                    target_dtype = torch.bfloat16 if device != "cpu" else torch.float32
                    lat = lat.to(device=device, dtype=target_dtype)
                call_kwargs["latents"] = lat
                resumed_from_step = int(cached.get("step", 0))
                remaining_sigmas = cached.get("remaining_sigmas")
                if isinstance(remaining_sigmas, list) and remaining_sigmas and "sigmas" in sig_params:
                    call_kwargs["sigmas"] = [float(s) for s in remaining_sigmas]
                    call_kwargs["num_inference_steps"] = len(remaining_sigmas)
                cache_hit = True

    def _on_step(pipeline, step_index, timestep, callback_kwargs):
        emit({"event": "progress", "step": int(step_index) + 1, "totalSteps": int(call_kwargs["num_inference_steps"])})
        if (
            args.step_cache_dir
            and args.step_cache_key
            and not cache_hit
            and int(step_index) + 1 == max(1, args.steps // 2)
            and isinstance(callback_kwargs, dict)
            and "latents" in callback_kwargs
        ):
            cache_dir = os.path.realpath(args.step_cache_dir)
            os.makedirs(cache_dir, exist_ok=True)
            tmp_pt = os.path.join(cache_dir, f"{args.step_cache_key}.latents.tmp.{os.getpid()}.pt")
            target_pt = os.path.join(cache_dir, f"{args.step_cache_key}.latents.pt")
            lat = callback_kwargs["latents"]
            lat_cpu = lat.detach().cpu() if hasattr(lat, "detach") else lat
            lat_cpu = unpack_packed_latents_if_needed(lat_cpu, args.width, args.height, vae_scale)
            next_step = int(step_index) + 1
            remaining_sigmas = None
            if next_step < args.steps and "sigmas" in sig_params:
                full_sigmas = [1.0 - (i / float(args.steps)) for i in range(args.steps)]
                remaining_sigmas = full_sigmas[next_step:]
            torch.save({"step": next_step, "latents": lat_cpu, "remaining_sigmas": remaining_sigmas}, tmp_pt)
            os.replace(tmp_pt, target_pt)
        return callback_kwargs

    if "callback_on_step_end" in sig_params:
        call_kwargs["callback_on_step_end"] = _on_step

    result = pipe(**call_kwargs)
    image = result.images[0].convert("RGB")

    # Post-decode exact RGB compositing outside the mask (specs/orvlet-engine-image-editing.md, row #2629):
    # guarantees zero pixel drift on black (mask == 0) pixels even when the diffusion VAE decodes full frames.
    if pil_mask is not None and pil_refs:
        image = composite_masked_edit(
            image,
            pil_refs[0],
            pil_mask,
            strength=args.strength,
            pipeline_accepts_strength=("strength" in sig_params),
        )

    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    tmp_out = f"{output_path}.tmp.{os.getpid()}.png"
    try:
        image.save(tmp_out, format="PNG")
        os.replace(tmp_out, output_path)
    finally:
        if os.path.exists(tmp_out):
            try:
                os.unlink(tmp_out)
            except OSError:
                pass

    emit({
        "event": "done",
        "ok": True,
        "outputPath": output_path,
        "modelClass": class_name,
        "referenceCount": len(refs),
        "strength": args.strength,
        "guidance": args.guidance,
        "steps": args.steps,
        "seed": args.seed,
        "width": args.width,
        "height": args.height,
        "cacheHit": cache_hit,
        "resumedFromStep": resumed_from_step,
        "sha256": sha256_file(output_path),
    })


if __name__ == "__main__":
    main()
