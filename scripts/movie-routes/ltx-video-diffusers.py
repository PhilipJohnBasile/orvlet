#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""A local video-model tool for Orvlet movie projects (specs/movie-projects.md, "Command routes").

Runs Lightricks LTX-Video (a 2B video diffusion model) from a folder the user already downloaded,
on this Mac's GPU (PyTorch MPS), and writes one short MP4. With --image the picture is the first
frame (image-to-video), which is how a shot's character or place reference conditions the clip.
With --last-image as well, both frames condition the clip through LTX-Video's frame-conditioning
pipeline (first frame at index 0, last frame at the final index). With --condition-video the last
--condition-frames frames of an earlier clip condition the start of this one, which is how Orvlet
makes one long shot in overlapping windows (specs/video-long-windows.md); --frames then sets the
exact frame count (8k+1).

This script is an example external tool. It is NOT part of Orvlet's runtime: Orvlet never installs
Python packages and never downloads a model. Install the packages yourself in a virtual
environment (torch, diffusers, transformers, accelerate, sentencepiece, imageio, imageio-ffmpeg,
pillow, protobuf) and point a command route at this file (see the spec). It makes no network request
when HF_HUB_OFFLINE=1 (set by the route) and the model folder is complete.

  ltx-video-diffusers.py --model DIR --prompt TEXT --seed N --duration S --width W --height H
                         --fps F --out FILE.mp4 [--image FILE] [--last-image FILE] [--steps N]
                         [--frames N] [--condition-video FILE.mp4 --condition-frames K]

Progress goes to stderr as "ORVLET_PROGRESS <step> <steps>" lines and, at the end, one
"ORVLET_STATS {json}" line with the peak resident memory and the peak Metal driver allocation.
"""
import json
import argparse
import math
import os
import sys


def snap(value: float, multiple: int, low: int, high: int) -> int:
    return max(low, min(high, int(round(value / multiple)) * multiple))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--duration", type=float, default=2.0)
    parser.add_argument("--width", type=int, required=True)
    parser.add_argument("--height", type=int, required=True)
    parser.add_argument("--fps", type=int, default=24)
    parser.add_argument("--out", required=True)
    parser.add_argument("--image")
    parser.add_argument("--last-image")
    # Row 2640: repeatable `path:frame_index:strength:mode` (mode replace or guide). Replace pins the frame's
    # latents outright (condition strength 1.0); guide conditions at the given strength.
    parser.add_argument("--keyframe", action="append", default=[])
    parser.add_argument("--steps", type=int, default=30)
    parser.add_argument("--long-side", type=int, default=512)
    parser.add_argument("--frames", type=int)
    parser.add_argument("--condition-video")
    parser.add_argument("--condition-frames", type=int, default=9)
    # Row 2641: two-stage in-context LoRA recipe. Stage 1 runs at half resolution with --ic-lora loaded;
    # stage 2 unloads the adapter and refines the upscaled stage-1 clip at full resolution (video-to-video,
    # --stage2-strength of the noise schedule, --stage2-steps steps).
    parser.add_argument("--two-stage", action="store_true")
    parser.add_argument("--ic-lora")
    parser.add_argument("--ic-lora-weight", type=float, default=1.0)
    parser.add_argument("--stage2-steps", type=int, default=12)
    parser.add_argument("--stage2-strength", type=float, default=0.6)
    parser.add_argument("--stage1-out")
    # One-stage alpha mode: the (alpha-generation) adapter makes a side-by-side clip, colour left and matte right;
    # --alpha-out splits it into a transparent ProRes 4444 .mov.
    parser.add_argument("--alpha-lora")
    parser.add_argument("--alpha-out")
    args = parser.parse_args()
    if args.two_stage and args.alpha_lora:
        parser.error("--alpha-lora is a one-stage mode; do not combine it with --two-stage")
    if args.alpha_out and not args.alpha_out.endswith(".mov"):
        parser.error("--alpha-out must be a .mov file")
    if args.frames is not None and (args.frames < 9 or (args.frames - 1) % 8 != 0):
        parser.error("--frames must be 8k+1 and at least 9")
    if args.condition_video and (args.condition_frames < 1 or (args.condition_frames - 1) % 8 != 0):
        parser.error("--condition-frames must be 8k+1")

    import torch
    from diffusers import LTXConditionPipeline, LTXImageToVideoPipeline, LTXPipeline
    from diffusers.pipelines.ltx.pipeline_ltx_condition import LTXVideoCondition
    from diffusers.utils import export_to_video, load_image

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    # The model works on multiples of 32 pixels and 8k+1 frames; keep the clip small and let the
    # movie export scale it to the project's size.
    scale = args.long_side / max(args.width, args.height)
    width = snap(args.width * scale, 32, 128, 1280)
    height = snap(args.height * scale, 32, 128, 1280)
    frames = max(9, 8 * math.ceil(args.duration * args.fps / 8) + 1)
    frames = min(frames, 8 * 12 + 1)
    if args.frames is not None:
        frames = args.frames
    # Non-zero keyframes are pinned natively (below); only frame 0 and the other conditions need the conditioning pipeline.
    conditioned = bool(args.last_image or args.condition_video or args.two_stage)

    if conditioned and not (args.two_stage and not (args.last_image or args.condition_video or args.keyframe)):
        pipeline_class = LTXConditionPipeline
    else:
        pipeline_class = LTXImageToVideoPipeline if args.image else LTXPipeline
    pipe = pipeline_class.from_pretrained(args.model, torch_dtype=torch.bfloat16, local_files_only=True)
    if pipeline_class is LTXConditionPipeline and pipe.scheduler.config.get("use_dynamic_shifting"):
        # LTX-Video 0.9.1 ships a dynamic-shift scheduler; the frame-conditioning pipeline does not
        # pass the shift, so it uses the same scheduler with a fixed shift.
        from diffusers import FlowMatchEulerDiscreteScheduler

        pipe.scheduler = FlowMatchEulerDiscreteScheduler.from_config(pipe.scheduler.config, use_dynamic_shifting=False)
    pipe.to(device)
    lora = args.alpha_lora or args.ic_lora
    if lora:
        pipe.load_lora_weights(lora, adapter_name="ic", local_files_only=True)
        pipe.set_adapters(["ic"], adapter_weights=[args.ic_lora_weight])
    # The image-to-video pipeline draws its conditioning noise on the model's device, so the generator
    # must live there; text-to-video keeps a CPU generator (same seed, same result on any Mac GPU).
    generator = torch.Generator(device=device if (args.image or conditioned) else "cpu").manual_seed(args.seed)
    peak = {"driver": 0}

    native_state = {}

    def native_targets(pipeline):
        """Latent frame (packed tokens) for each native keyframe: the still encoded as a static 9-frame clip, whose
        second latent frame is what a later latent frame of the causal video VAE holds for a still scene."""
        if native_state:
            return native_state
        lat_h, lat_w = height // pipeline.vae_spatial_compression_ratio, width // pipeline.vae_spatial_compression_ratio
        for image, index, strength, mode in native_keyframes:
            frame = pipeline.video_processor.preprocess(image, height=height, width=width)  # (1, C, H, W)
            clip = frame.unsqueeze(2).repeat(1, 1, 1 if index == 0 else 1 + pipeline.vae_temporal_compression_ratio, 1, 1)
            clip = clip.to(device=device, dtype=pipeline.vae.dtype)
            latent = pipeline.vae.encode(clip).latent_dist.mode()
            latent = pipeline._normalize_latents(latent, pipeline.vae.latents_mean, pipeline.vae.latents_std)
            target = latent[:, :, 0:1] if index == 0 else latent[:, :, 1:2]  # (1, C, 1, h, w)
            packed = pipeline._pack_latents(target, pipeline.transformer_spatial_patch_size, pipeline.transformer_temporal_patch_size)
            native_state[index] = (packed, lat_h * lat_w, strength, mode)
        return native_state

    def on_step(pipeline, step, timestep, tensors):
        if device == "mps":
            peak["driver"] = max(peak["driver"], int(torch.mps.driver_allocated_memory()))
        print(f"ORVLET_PROGRESS {step + 1} {args.steps}", file=sys.stderr, flush=True)
        if native_keyframes and "latents" in tensors:
            latents = tensors["latents"]
            sigmas = pipeline.scheduler.sigmas
            sigma = float(sigmas[min(step + 1, len(sigmas) - 1)])
            gen = torch.Generator(device="cpu").manual_seed(args.seed + 17)
            for index, (packed, per_frame, strength, mode) in native_targets(pipeline).items():
                frame = index // pipeline.vae_temporal_compression_ratio
                lo, hi = frame * per_frame, (frame + 1) * per_frame
                noise = torch.randn(packed.shape, generator=gen).to(latents.device, latents.dtype)
                target = (1 - sigma) * packed.to(latents.device, latents.dtype) + sigma * noise
                latents[:, lo:hi] = target if mode == "replace" else torch.lerp(latents[:, lo:hi], target, strength)
            tensors["latents"] = latents
        return tensors

    common = dict(
        prompt=args.prompt,
        negative_prompt="worst quality, inconsistent motion, blurry, jittery, distorted",
        width=width,
        height=height,
        num_frames=frames,
        frame_rate=args.fps,
        num_inference_steps=args.steps,
        generator=generator,
        callback_on_step_end=on_step,
    )
    native_keyframes = []
    if conditioned:
        conditions = []
        if args.condition_video:
            carried = last_frames(args.condition_video, args.condition_frames, width, height)
            conditions.append(LTXVideoCondition(video=carried, frame_index=0, strength=1.0))
        elif args.image:
            conditions.append(LTXVideoCondition(image=load_image(args.image), frame_index=0, strength=1.0))
        if args.last_image:
            conditions.append(LTXVideoCondition(image=load_image(args.last_image), frame_index=frames - 1, strength=1.0))
        common["conditions"] = conditions
    elif args.image:
        common["image"] = load_image(args.image)
    for spec in args.keyframe:
        path, index, strength, mode = spec.rsplit(":", 3)
        if mode not in ("replace", "guide"):
            parser.error(f"--keyframe mode must be replace or guide: {spec}")
        index = int(index)
        if not 0 <= index < frames:
            parser.error(f"--keyframe frame {index} is outside the {frames}-frame clip")
        effective = 1.0 if mode == "replace" else float(strength)
        # Row 2640: diffusers adds a non-zero condition as extra guidance tokens, which does not pin the frame
        # (measured: the still appears nowhere in the clip). Every keyframe is pinned natively in latent space.
        native_keyframes.append((load_image(path), index, effective, mode))
    if args.two_stage:
        from PIL import Image

        full_w, full_h = width, height
        common["width"], common["height"] = snap(full_w / 2, 32, 64, full_w), snap(full_h / 2, 32, 64, full_h)
        if not common.get("conditions"):
            common.pop("conditions", None)
        stage1 = pipe(**common).frames[0]
        # Stage 2 needs the frame-conditioning pipeline (video-to-video); it shares the loaded components.
        if not isinstance(pipe, LTXConditionPipeline):
            pipe = LTXConditionPipeline(**pipe.components)
            from diffusers import FlowMatchEulerDiscreteScheduler

            pipe.scheduler = FlowMatchEulerDiscreteScheduler.from_config(pipe.scheduler.config, use_dynamic_shifting=False)
        if args.stage1_out:
            export_to_video(stage1, args.stage1_out, fps=args.fps)
        stats_stage1 = {"stage1Width": common["width"], "stage1Height": common["height"]}
        if lora:
            pipe.unload_lora_weights()
        refined = [frame.resize((full_w, full_h), Image.LANCZOS) for frame in stage1]
        common2 = dict(common, width=full_w, height=full_h, num_inference_steps=args.stage2_steps,
                       denoise_strength=args.stage2_strength,
                       conditions=[LTXVideoCondition(video=refined, frame_index=0, strength=1.0)])
        args.steps = args.stage2_steps
        result = pipe(**common2)
    else:
        stats_stage1 = {}
        result = pipe(**common)
    export_to_video(result.frames[0], args.out, fps=args.fps)
    if args.alpha_out:
        split_sbs_alpha(result.frames[0], args.alpha_out, args.fps)
    print(f"wrote {args.out}: {width}x{height}, {frames} frames at {args.fps} fps on {device}", file=sys.stderr)
    import resource

    # ru_maxrss is in bytes on macOS.
    stats = {"peakRssBytes": int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss), "peakMetalDriverBytes": peak["driver"], "frames": frames, "width": width, "height": height, **stats_stage1}
    print("ORVLET_STATS " + json.dumps(stats), file=sys.stderr, flush=True)
    return 0


def split_sbs_alpha(frames, out, fps):
    """Colour on the left half, matte on the right half of every frame, to a ProRes 4444 clip with alpha."""
    import subprocess
    import tempfile

    import numpy as np
    from PIL import Image

    with tempfile.TemporaryDirectory() as tmp:
        for index, frame in enumerate(frames):
            rgb = np.asarray(frame.convert("RGB"))
            half = rgb.shape[1] // 2
            matte = np.asarray(Image.fromarray(rgb[:, half : half * 2]).convert("L"))
            rgba = np.dstack([rgb[:, :half], matte])
            Image.fromarray(rgba, "RGBA").save(os.path.join(tmp, "%05d.png" % index))
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(fps), "-i", os.path.join(tmp, "%05d.png"),
             "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", out],
            check=True,
        )


def last_frames(path, count, width, height):
    """The last `count` frames of an earlier clip, as PIL images at this clip's size."""
    import imageio.v3 as iio
    from PIL import Image

    frames = [Image.fromarray(frame).convert("RGB") for frame in iio.imiter(path)]
    if len(frames) < count:
        raise SystemExit(f"the condition video has {len(frames)} frames; {count} are needed")
    return [frame.resize((width, height), Image.LANCZOS) if frame.size != (width, height) else frame for frame in frames[-count:]]


if __name__ == "__main__":
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    sys.exit(main())
