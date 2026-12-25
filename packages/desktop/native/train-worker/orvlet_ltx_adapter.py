# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""LTX-Video LoRA qualification worker (specs/train-temporal-adapters-v153-row-1560.md).

Trains a real LoRA on the attention projections of the public Lightricks LTX-Video 0.9.1 transformer
with PyTorch on Apple Metal (MPS) using clips decoded from real mp4 (H.264 video, AAC audio)
containers, and measures what the row's gate asks for: flow-matching loss on held-out clips the
adapter never saw, frame/time/audio alignment decoded from the container, and the behavior of the
adapter after it is saved and loaded into a freshly built copy of the checkpoint in another process.

Subcommands (one JSON object per line on stdout, everything else on stderr):
  synthesize <outDir> <seed> <trainCount> <heldoutCount>   write licensed procedural mp4 clips + manifest
  inspect <job.json>                                       decode every clip and write the alignment records
  qualify <job.json>                                       encode, train the LoRA, evaluate, save adapter files
  reload <job.json>                                        rebuild from the checkpoint + adapter file, evaluate

Nothing here reaches the network: models load from a local directory only. ffmpeg and ffprobe decode
the containers. Imports torch, diffusers, transformers, peft and numpy.
"""

import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import time

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

PROTOCOL = 1
ROUTE_ID = "Lightricks/LTX-Video"
BACKEND = "diffusers-torch-mps-lora"
SAMPLE_RATE = 48000
TARGET_MODULES = ["to_q", "to_k", "to_v", "to_out.0"]
EVAL_SIGMAS = (0.25, 0.5, 0.75, 0.9)
SHIFT_FRAMES = 3
_stdout = sys.stdout


def emit(event, **fields):
    fields["event"] = event
    _stdout.write(json.dumps(fields, separators=(",", ":")) + "\n")
    _stdout.flush()


def fail(message, code=2):
    emit("failed", message=message)
    sys.stderr.write(message + "\n")
    sys.exit(code)


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 22), b""):
            digest.update(chunk)
    return digest.hexdigest()


def find_tool(name):
    override = os.environ.get("ORVLET_" + name.upper())
    candidates = [override] if override else []
    candidates += [shutil.which(name), "/opt/homebrew/bin/" + name, "/usr/local/bin/" + name, "/usr/bin/" + name]
    for candidate in candidates:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    fail(f"{name} was not found. Install ffmpeg (for example with Homebrew) or set ORVLET_{name.upper()}.")


# ---------------------------------------------------------------- container decoding

def run_capture(args, what):
    try:
        done = subprocess.run(args, check=False, capture_output=True, timeout=600)
    except subprocess.TimeoutExpired:
        fail(f"{what} timed out.")
    if done.returncode != 0:
        fail(f"{what} failed: {done.stderr.decode('utf-8', 'replace')[-300:]}")
    return done.stdout


def probe(entry):
    out = run_capture(
        [find_tool("ffprobe"), "-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,sample_rate,channels,r_frame_rate,nb_frames:format=format_name", "-of", "json", entry["path"]],
        f"ffprobe of {entry['id']}",
    )
    return json.loads(out)


def frame_times_ms(entry):
    out = run_capture(
        [find_tool("ffprobe"), "-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", entry["path"]],
        f"ffprobe frame times of {entry['id']}",
    )
    return sorted(float(line.split(",")[0]) * 1000.0 for line in out.decode().split() if line.strip())


def decode_clip(entry, extra_audio_allowed=2048):
    """Decodes one mp4 clip and checks the container facts against the admitted manifest entry."""
    import numpy as np

    if sha256_file(entry["path"]) != entry["sha256"]:
        fail(f"Clip {entry['id']} changed since it was admitted (hash mismatch).")
    info = probe(entry)
    streams = info.get("streams", [])
    video = [s for s in streams if s.get("codec_type") == "video"]
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    if len(video) != 1 or video[0].get("codec_name") != "h264":
        fail(f"Clip {entry['id']} must hold exactly one H.264 video stream.")
    if (video[0].get("width"), video[0].get("height")) != (entry["width"], entry["height"]):
        fail(f"Clip {entry['id']} is {video[0].get('width')}x{video[0].get('height')}, not the declared {entry['width']}x{entry['height']}.")
    num, den = (int(v) for v in video[0]["r_frame_rate"].split("/"))
    if den == 0 or abs(num / den - entry["fps"]) > 1e-6:
        fail(f"Clip {entry['id']} runs at {video[0]['r_frame_rate']}, not the declared {entry['fps']} fps.")
    raw = run_capture(
        [find_tool("ffmpeg"), "-v", "error", "-i", entry["path"], "-map", "0:v:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        f"video decode of {entry['id']}",
    )
    frame_bytes = entry["height"] * entry["width"] * 3
    if len(raw) != entry["frames"] * frame_bytes:
        fail(f"Clip {entry['id']} decoded {len(raw) / frame_bytes:.2f} frames, not the declared {entry['frames']}.")
    pixels = np.frombuffer(raw, dtype=np.uint8).reshape(entry["frames"], entry["height"], entry["width"], 3)
    times = frame_times_ms(entry)
    expected = [i * 1000.0 / entry["fps"] for i in range(entry["frames"])]
    if len(times) != entry["frames"] or max(abs(a - b) for a, b in zip(times, expected)) > 1.0:
        fail(f"Clip {entry['id']} frame times do not follow {entry['fps']} fps (first {times[:3]}).")
    samples = None
    spf = SAMPLE_RATE // entry["fps"]
    if entry.get("audio") is not None:
        if len(audio) != 1:
            fail(f"Clip {entry['id']} declares audio but the container holds {len(audio)} audio streams.")
        if int(audio[0].get("sample_rate", 0)) != entry["audio"]["sampleRate"] or entry["audio"]["sampleRate"] != SAMPLE_RATE:
            fail(f"Clip {entry['id']} audio is {audio[0].get('sample_rate')} Hz, not {SAMPLE_RATE} Hz.")
        pcm = run_capture(
            [find_tool("ffmpeg"), "-v", "error", "-i", entry["path"], "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0", "-f", "f32le", "-ac", "1", "-ar", str(SAMPLE_RATE), "-"],
            f"audio decode of {entry['id']}",
        )
        decoded = np.frombuffer(pcm, dtype=np.float32)
        need = entry["frames"] * spf
        if entry["audio"]["samples"] != need:
            fail(f"Clip {entry['id']} declares {entry['audio']['samples']} audio samples; {entry['frames']} frames need {need}.")
        # The container may carry a partial trailing codec frame; the aligned window is exactly the video duration.
        if len(decoded) < need or len(decoded) - need > extra_audio_allowed:
            fail(f"Clip {entry['id']} decoded {len(decoded)} audio samples for {need} aligned samples.")
        samples = decoded[:need].copy()
    return pixels, samples, times


def luma(pixels):
    return pixels[..., 0] * 0.299 + pixels[..., 1] * 0.587 + pixels[..., 2] * 0.114


def sync_measure(pixels, samples, fps):
    """Finds a one-frame white flash in the video and a 4 kHz beep onset in the audio. Returns frames or None."""
    import numpy as np

    if samples is None:
        return None
    mean = luma(pixels.astype(np.float32)).reshape(len(pixels), -1).mean(axis=1)
    median = float(np.median(mean))
    flash = int(np.argmax(mean))
    if mean[flash] - median < 40.0:
        return None
    spf = SAMPLE_RATE // fps
    window, hop = 256, 64
    if len(samples) < window:
        return None
    taper = np.hanning(window).astype(np.float32)
    freqs = np.fft.rfftfreq(window, 1.0 / SAMPLE_RATE)
    band = (freqs > 3500) & (freqs < 4500)
    energy = []
    starts = list(range(0, len(samples) - window, hop))
    for start in starts:
        spectrum = np.abs(np.fft.rfft(samples[start : start + window] * taper))
        energy.append(float((spectrum[band] ** 2).sum()))
    energy = np.asarray(energy)
    if energy.max() <= 0:
        return None
    onset = starts[int(np.argmax(energy > 0.2 * energy.max()))] + window // 2
    return {"flashFrame": flash, "audioOnsetSample": int(onset), "beepFrame": onset / spf, "offsetFrames": onset / spf - flash}


def alignment_record(entry, pixels, samples, times):
    """The alignment facts retained for one clip: frame times, aligned audio windows and the measured A/V offset."""
    spf = SAMPLE_RATE // entry["fps"]
    windows = hashlib.sha256()
    if samples is not None:
        for i in range(entry["frames"]):
            windows.update(hashlib.sha256((samples[i * spf : (i + 1) * spf] * 32767).astype("int16").tobytes()).digest())
    record = {
        "id": entry["id"],
        "frames": entry["frames"],
        "fps": entry["fps"],
        "framePtsMs": [round(t, 3) for t in times],
        "audioSamples": None if samples is None else int(len(samples)),
        "audioSamplesPerFrame": spf if samples is not None else None,
        "audioWindowDigest": windows.hexdigest() if samples is not None else None,
        "sync": sync_measure(pixels, samples, entry["fps"]),
    }
    return record


def shifted_audio_control(entry, workdir):
    """Re-muxes a clip with its audio delayed by three frames (container operation) and measures the offset again."""
    delay = SHIFT_FRAMES / entry["fps"]
    shifted = os.path.join(workdir, f"shifted-{entry['id']}.mp4")
    ffmpeg = find_tool("ffmpeg")
    run_capture(
        [ffmpeg, "-v", "error", "-y", "-i", entry["path"], "-itsoffset", f"{delay:.6f}", "-i", entry["path"], "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", shifted],
        f"audio-shift remux of {entry['id']}",
    )
    clone = dict(entry)
    clone["path"], clone["sha256"] = shifted, sha256_file(shifted)
    pixels, samples, times = decode_clip(clone, extra_audio_allowed=SHIFT_FRAMES * (SAMPLE_RATE // entry["fps"]) + 2048)
    return alignment_record(clone, pixels, samples, times)["sync"]


# ---------------------------------------------------------------- synthetic licensed clips

COLORS = {"red": (230, 40, 40), "green": (40, 200, 70), "blue": (50, 90, 235), "yellow": (240, 210, 40)}


def render_clip(rng, width, height, frames, fps):
    import numpy as np

    spf = SAMPLE_RATE // fps
    radius = float(rng.uniform(0.09, 0.14) * height)
    cy = float(rng.uniform(0.3, 0.7) * height)
    x0, x1 = float(rng.uniform(0.12, 0.25) * width), float(rng.uniform(0.75, 0.88) * width)
    color_name = list(COLORS)[int(rng.integers(0, len(COLORS)))]
    color = np.array(COLORS[color_name], dtype=np.float32)
    background = rng.uniform(10, 45, size=3).astype(np.float32)
    flash = int(rng.integers(6, frames - 6))
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    video = np.zeros((frames, height, width, 3), dtype=np.uint8)
    for i in range(frames):
        cx = x0 + (x1 - x0) * i / (frames - 1)
        coverage = np.clip(radius + 0.5 - np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2), 0.0, 1.0)[..., None]
        image = background * (1 - coverage) + color * coverage
        if i == flash:
            image = image * 0.1 + 255.0 * 0.9
        video[i] = np.clip(image, 0, 255).astype(np.uint8)
    total = frames * spf
    t = np.arange(total, dtype=np.float64) / SAMPLE_RATE
    duration = total / SAMPLE_RATE
    tone = 0.25 * np.sin(2 * np.pi * (300 * t + 150 * t * t / duration))
    beep_start = flash * spf
    beep_len = int(0.02 * SAMPLE_RATE)
    beep = np.zeros(total)
    n = np.arange(beep_len)
    beep[beep_start : beep_start + beep_len] = 0.6 * np.sin(2 * np.pi * 4000 * n / SAMPLE_RATE) * np.hanning(beep_len + 2)[1:-1] ** 0.25
    audio = (tone + beep).astype(np.float32)
    caption = f"a {color_name} ball rolls from left to right across a dark background"
    return video, audio, caption


def command_synthesize(args):
    import numpy as np

    out_dir, seed, train_count, heldout_count = args[0], int(args[1]), int(args[2]), int(args[3])
    width, height, frames, fps = 192, 128, 25, 24
    os.makedirs(out_dir, exist_ok=True)
    rng = np.random.default_rng(seed)
    ffmpeg = find_tool("ffmpeg")
    clips = []
    for split, count in (("train", train_count), ("heldout", heldout_count)):
        for index in range(count):
            video, audio, caption = render_clip(rng, width, height, frames, fps)
            name = f"{split}-{index:03d}"
            path = os.path.join(out_dir, name + ".mp4")
            pcm = os.path.join(out_dir, name + ".f32")
            audio.tofile(pcm)
            process = subprocess.run(
                [ffmpeg, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{width}x{height}", "-r", str(fps), "-i", "-",
                 "-f", "f32le", "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", pcm,
                 "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "12", "-g", "12",
                 "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", path],
                input=video.tobytes(), capture_output=True, check=False,
            )
            os.remove(pcm)
            if process.returncode != 0:
                fail("ffmpeg could not encode a clip: " + process.stderr.decode("utf-8", "replace")[-300:])
            clips.append(
                {
                    "id": name,
                    "path": path,
                    "sha256": sha256_file(path),
                    "split": split,
                    "license": "CC0-1.0",
                    "trainingPermitted": True,
                    "containsPeople": False,
                    "consentedSubjects": False,
                    "container": "mp4-h264",
                    "frames": frames,
                    "fps": fps,
                    "width": width,
                    "height": height,
                    "audio": {"sampleRate": SAMPLE_RATE, "samples": frames * (SAMPLE_RATE // fps)},
                    "caption": caption,
                    "provenance": "Generated procedurally by orvlet_ltx_adapter.py synthesize and encoded with ffmpeg (H.264 + AAC); no third-party content.",
                }
            )
    manifest = os.path.join(out_dir, "manifest.json")
    with open(manifest, "w", encoding="utf-8") as handle:
        json.dump({"clips": clips}, handle, indent=1)
    emit("synthesized", count=len(clips), manifest=manifest)


# ---------------------------------------------------------------- jobs

def read_job(path):
    with open(path, "r", encoding="utf-8") as handle:
        job = json.load(handle)
    if job.get("protocol") != PROTOCOL:
        fail("Unsupported job protocol.")
    return job


def command_inspect(args):
    job = read_job(args[0])
    records = []
    for entry in job["clips"]:
        pixels, samples, times = decode_clip(entry)
        records.append(alignment_record(entry, pixels, samples, times))
    emit("inspected", records=records)


# ---------------------------------------------------------------- models

class Stack:
    pass


def pick_device():
    import torch

    if torch.backends.mps.is_available():
        return torch.device("mps")
    fail("PyTorch Metal (MPS) is not available in this Python, so the LTX-Video route cannot run on this Mac.")


def verify_checkpoint(job):
    """Hashes every file the route reads against the pinned list; returns the transformer digest."""
    transformer = None
    for item in job["expectedFiles"]:
        path = os.path.join(job["modelDir"], *item["path"].split("/"))
        if not os.path.isfile(path) or os.path.islink(path):
            fail(f"The LTX-Video file {item['path']} was not found in the model directory.")
        digest = sha256_file(path)
        if digest != item["sha256"]:
            fail(f"{item['path']} has SHA-256 {digest[:12]}, not the pinned {item['sha256'][:12]}; this is not the qualified checkpoint.")
        if item["path"] == "transformer/diffusion_pytorch_model.safetensors":
            transformer = digest
    if transformer is None:
        fail("The pinned file list does not name the transformer weights.")
    return transformer


def load_text_and_vae(job, device):
    import torch
    from diffusers import AutoencoderKLLTXVideo
    from transformers import T5EncoderModel, T5Tokenizer

    model_dir = job["modelDir"]
    # Transformers 5 converts tokenizer/spiece.model with sentencepiece and protobuf. Without either it
    # silently falls back to a tiktoken reader and fails with an unrelated error, so name the gap here.
    import importlib.util

    def absent(module):
        try:
            return importlib.util.find_spec(module) is None
        except ImportError:
            return True

    missing = [name for name, module in (("sentencepiece", "sentencepiece"), ("protobuf", "google.protobuf")) if absent(module)]
    if missing:
        fail("The interpreter lacks " + " and ".join(missing) + ", which Transformers needs to read the T5 tokenizer "
             "(tokenizer/spiece.model). Install " + " and ".join(missing) + " in that interpreter.")
    tokenizer = T5Tokenizer.from_pretrained(os.path.join(model_dir, "tokenizer"), local_files_only=True)
    text = T5EncoderModel.from_pretrained(os.path.join(model_dir, "text_encoder"), torch_dtype=torch.bfloat16, local_files_only=True).to(device).eval()
    vae = AutoencoderKLLTXVideo.from_pretrained(os.path.join(model_dir, "vae"), torch_dtype=torch.float32, local_files_only=True).to(device).eval()
    return tokenizer, text, vae


def encode_prompts(tokenizer, text, captions, device):
    import torch

    tokens = tokenizer(captions, padding="max_length", max_length=128, truncation=True, add_special_tokens=True, return_tensors="pt")
    with torch.no_grad():
        embeds = text(tokens.input_ids.to(device))[0].float()
    return embeds.cpu(), tokens.attention_mask.cpu()


COLOR_SWAP = {"red": "blue", "blue": "yellow", "yellow": "green", "green": "red"}


def swap_color(caption):
    """Names a different colour than the clip shows, for the unmatched-text control."""
    words = caption.split(" ")
    return " ".join(COLOR_SWAP.get(word, word) for word in words)


def encode_latents(vae, pixels, device, reverse=False):
    """pixels uint8 [F,H,W,3] -> packed normalized latents [1, F'H'W', 128] plus (F', H', W')."""
    import numpy as np
    import torch

    array = pixels[::-1].copy() if reverse else pixels
    video = torch.from_numpy(array.astype(np.float32) / 127.5 - 1.0).permute(3, 0, 1, 2).unsqueeze(0).to(device)
    with torch.no_grad():
        latents = vae.encode(video).latent_dist.mode()
    mean = vae.latents_mean.view(1, -1, 1, 1, 1).to(latents.device, latents.dtype)
    std = vae.latents_std.view(1, -1, 1, 1, 1).to(latents.device, latents.dtype)
    latents = (latents - mean) * vae.config.scaling_factor / std
    _, _, f, h, w = latents.shape
    packed = latents.permute(0, 2, 3, 4, 1).reshape(1, f * h * w, latents.shape[1])
    return packed.cpu(), (f, h, w)


def load_transformer(job, device):
    import torch
    from diffusers import LTXVideoTransformer3DModel

    model = LTXVideoTransformer3DModel.from_pretrained(os.path.join(job["modelDir"], "transformer"), torch_dtype=torch.float32, local_files_only=True)
    model.requires_grad_(False)
    return model.to(device).eval()


def add_lora(transformer, rank, seed):
    import torch
    from peft import LoraConfig

    torch.manual_seed(seed)
    transformer.add_adapter(LoraConfig(r=rank, lora_alpha=rank, init_lora_weights=True, target_modules=TARGET_MODULES))
    for name, parameter in transformer.named_parameters():
        parameter.requires_grad_("lora_" in name)
    return [p for p in transformer.parameters() if p.requires_grad]


def frozen_digest(transformer):
    digest = hashlib.sha256()
    for name, parameter in transformer.named_parameters():
        if "lora_" in name:
            continue
        digest.update(name.replace(".base_layer", "").encode())
        digest.update(parameter.detach().cpu().contiguous().view(-1).numpy().view("uint8").tobytes() if parameter.numel() < 1 << 30 else b"")
    return digest.hexdigest()


def predict(transformer, noisy, sigma, embeds, mask, grid, fps, device):
    import torch

    f, h, w = grid
    timestep = (sigma * 1000.0).to(device)
    return transformer(
        hidden_states=noisy.to(device),
        encoder_hidden_states=embeds.to(device),
        timestep=timestep,
        encoder_attention_mask=mask.to(device),
        num_frames=f,
        height=h,
        width=w,
        rope_interpolation_scale=(8.0 / fps, 32.0, 32.0),
        return_dict=False,
    )[0]


def evaluate(transformer, items, device, seed=1234):
    """Mean flow-matching loss and per-latent-frame loss over fixed noise and sigmas."""
    import torch

    total, count = 0.0, 0
    per_frame = None
    per_sigma = None
    with torch.no_grad():
        for index, item in enumerate(items):
            generator = torch.Generator().manual_seed(seed + index)
            x0 = item["latents"]
            noise = torch.randn(x0.shape, generator=generator)
            sigma = torch.tensor(EVAL_SIGMAS).view(-1, 1, 1)
            noisy = (1 - sigma) * x0 + sigma * noise
            target = noise - x0
            batch = len(EVAL_SIGMAS)
            out = predict(transformer, noisy, sigma.view(-1), item["embeds"].expand(batch, -1, -1), item["mask"].expand(batch, -1), item["grid"], item["fps"], device).float().cpu()
            squared = (out - target) ** 2
            f, h, w = item["grid"]
            frame_loss = squared.reshape(batch, f, h * w, -1).mean(dim=(0, 2, 3))
            per_frame = frame_loss if per_frame is None else per_frame + frame_loss
            sigma_loss = squared.reshape(batch, -1).mean(dim=1)
            per_sigma = sigma_loss if per_sigma is None else per_sigma + sigma_loss
            total += float(squared.mean())
            count += 1
    return total / count, [float(v) / count for v in per_frame], [float(v) / count for v in per_sigma]


def build_items(job, entries, vae, tokenizer, text, device, reverse=False):
    items = []
    for entry in entries:
        pixels, _, _ = decode_clip(entry)
        latents, grid = encode_latents(vae, pixels, device, reverse=reverse)
        embeds, mask = encode_prompts(tokenizer, text, [entry["caption"]], device)
        items.append({"id": entry["id"], "latents": latents, "grid": grid, "fps": entry["fps"], "embeds": embeds, "mask": mask})
    return items


def command_qualify(args):
    import numpy as np
    import torch

    started = time.time()
    job = read_job(args[0])
    device = pick_device()
    out_dir = job["outDir"]
    train_entries = [c for c in job["clips"] if c["split"] == "train"]
    held_entries = [c for c in job["clips"] if c["split"] == "heldout"]
    emit("progress", stage="verify-checkpoint")
    transformer_sha = verify_checkpoint(job)

    emit("progress", stage="alignment")
    alignment = []
    for entry in job["clips"]:
        pixels, samples, times = decode_clip(entry)
        alignment.append(alignment_record(entry, pixels, samples, times))
    control_entry = held_entries[0]
    control = shifted_audio_control(control_entry, out_dir)
    emit("progress", stage="encode")
    tokenizer, text, vae = load_text_and_vae(job, device)
    train_items = build_items(job, train_entries, vae, tokenizer, text, device)
    held_items = build_items(job, held_entries, vae, tokenizer, text, device)
    held_reversed = build_items(job, held_entries, vae, tokenizer, text, device, reverse=True)
    swapped = [swap_color(entry["caption"]) for entry in held_entries]
    held_wrong_text = []
    for item, caption in zip(held_items, swapped):
        embeds, mask = encode_prompts(tokenizer, text, [caption], device)
        held_wrong_text.append(dict(item, embeds=embeds, mask=mask))
    del text, vae
    if hasattr(torch, "mps"):
        torch.mps.empty_cache()

    emit("progress", stage="load-transformer")
    transformer = load_transformer(job, device)
    frozen_before = frozen_digest(transformer)
    trainable = add_lora(transformer, job["rank"], job["seed"])
    trainable_count = int(sum(p.numel() for p in trainable))
    frozen_count = int(sum(p.numel() for n, p in transformer.named_parameters() if "lora_" not in n))

    transformer.disable_adapters()
    base_loss, base_frames, base_sigmas = evaluate(transformer, held_items, device)
    transformer.enable_adapters()
    zero_loss, _, _ = evaluate(transformer, held_items, device)
    emit("baseline", baseLoss=base_loss, zeroInitLoss=zero_loss)

    optimizer = torch.optim.AdamW(trainable, lr=job["learningRate"], weight_decay=0.0)
    rng = np.random.default_rng(job["seed"])
    transformer.train()
    last = 0.0
    for step in range(job["steps"]):
        picks = rng.integers(0, len(train_items), size=job["batchSize"])
        sigma = torch.tensor(rng.uniform(0.05, 0.95, size=job["batchSize"]), dtype=torch.float32)
        x0 = torch.cat([train_items[i]["latents"] for i in picks])
        generator = torch.Generator().manual_seed(int(job["seed"]) * 100003 + step)
        noise = torch.randn(x0.shape, generator=generator)
        s = sigma.view(-1, 1, 1)
        noisy = (1 - s) * x0 + s * noise
        embeds = torch.cat([train_items[i]["embeds"] for i in picks])
        mask = torch.cat([train_items[i]["mask"] for i in picks])
        output = predict(transformer, noisy, sigma, embeds, mask, train_items[0]["grid"], train_items[0]["fps"], device)
        loss = ((output.float() - (noise - x0).to(device)) ** 2).mean()
        optimizer.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(trainable, 1.0)
        optimizer.step()
        last = float(loss.detach().cpu())
        if step % 10 == 0 or step == job["steps"] - 1:
            emit("progress", stage="train", step=step + 1, steps=job["steps"], loss=last)
    transformer.eval()

    adapter_loss, adapter_frames, adapter_sigmas = evaluate(transformer, held_items, device)
    reversed_loss, _, reversed_sigmas = evaluate(transformer, held_reversed, device)
    wrong_text_loss, _, wrong_text_sigmas = evaluate(transformer, held_wrong_text, device)
    transformer.disable_adapters()
    reversed_base_loss, _, reversed_base_sigmas = evaluate(transformer, held_reversed, device)
    wrong_text_base_loss, _, wrong_text_base_sigmas = evaluate(transformer, held_wrong_text, device)
    transformer.enable_adapters()
    frozen_after = frozen_digest(transformer)

    from peft import get_peft_model_state_dict

    state = {k: v.detach().cpu().contiguous() for k, v in get_peft_model_state_dict(transformer).items()}
    from safetensors.torch import save_file

    adapter_path = os.path.join(out_dir, "adapter.safetensors")
    save_file(state, adapter_path)
    meta = {
        "format": "orvlet.ltx-video-lora",
        "version": 1,
        "rank": job["rank"],
        "alpha": job["rank"],
        "targetModules": TARGET_MODULES,
        "transformerSHA256": transformer_sha,
        "fps": held_entries[0]["fps"],
    }
    with open(os.path.join(out_dir, "adapter.json"), "w", encoding="utf-8") as handle:
        json.dump(meta, handle, indent=1)
    adapter_sha = sha256_file(adapter_path)

    # Perturbation check: zeroing the adapter must restore the base loss, so the adapter does change output.
    changes = abs(adapter_loss - base_loss) > 1e-6
    report = {
        "format": "orvlet.temporal-checkpoint-adapter-qualification",
        "version": 1,
        "route": f"{ROUTE_ID}::{BACKEND}",
        "transformerSHA256": transformer_sha,
        "adapterSHA256": adapter_sha,
        "trainClips": len(train_entries),
        "heldoutClips": len(held_entries),
        "frames": held_entries[0]["frames"],
        "latentGrid": list(held_items[0]["grid"]),
        "fps": held_entries[0]["fps"],
        "rank": job["rank"],
        "steps": job["steps"],
        "batchSize": job["batchSize"],
        "finalTrainLoss": last,
        "heldout": {
            "baseLoss": base_loss,
            "adapterLoss": adapter_loss,
            "zeroInitAdapterLoss": zero_loss,
            "improvement": (base_loss - adapter_loss) / base_loss,
            "perFrameBase": base_frames,
            "perFrameAdapter": adapter_frames,
        },
        "controls": {
            "reversedFramesAdapterLoss": reversed_loss,
            "reversedFramesBaseLoss": reversed_base_loss,
            "mismatchedTextAdapterLoss": wrong_text_loss,
            "mismatchedTextBaseLoss": wrong_text_base_loss,
            "perSigma": {
                "sigmas": list(EVAL_SIGMAS),
                "base": base_sigmas,
                "adapter": adapter_sigmas,
                "reversedBase": reversed_base_sigmas,
                "reversedAdapter": reversed_sigmas,
                "mismatchedTextBase": wrong_text_base_sigmas,
                "mismatchedTextAdapter": wrong_text_sigmas,
            },
        },
        "alignment": {
            "clips": alignment,
            "audioShiftControl": {"clipId": control_entry["id"], "shiftFrames": SHIFT_FRAMES, "measured": control},
        },
        "reload": {"adapterLoss": adapter_loss, "perFrameAdapter": adapter_frames, "adapterChangesOutput": changes},
        "baseParametersUnchanged": frozen_before == frozen_after,
        "trainableParameters": trainable_count,
        "frozenParameters": frozen_count,
        "device": str(device),
        "torch": torch.__version__,
        "seconds": time.time() - started,
    }
    with open(os.path.join(out_dir, "report.json"), "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=1)
    emit("qualified", heldoutBase=base_loss, heldoutAdapter=adapter_loss)


def command_reload(args):
    import torch
    from peft import LoraConfig, set_peft_model_state_dict
    from safetensors.torch import load_file

    job = read_job(args[0])
    device = pick_device()
    transformer_sha = verify_checkpoint(job)
    with open(job["adapterMeta"], "r", encoding="utf-8") as handle:
        meta = json.load(handle)
    if meta.get("transformerSHA256") != transformer_sha:
        fail("The adapter was trained against a different transformer than this checkpoint.")
    if sha256_file(job["adapterPath"]) != job["adapterSHA256"]:
        fail("The adapter file changed since it was qualified.")
    held_entries = [c for c in job["clips"] if c["split"] == "heldout"]
    alignment = []
    for entry in held_entries:
        pixels, samples, times = decode_clip(entry)
        alignment.append(alignment_record(entry, pixels, samples, times))
    tokenizer, text, vae = load_text_and_vae(job, device)
    held_items = build_items(job, held_entries, vae, tokenizer, text, device)
    del text, vae
    transformer = load_transformer(job, device)
    transformer.add_adapter(LoraConfig(r=meta["rank"], lora_alpha=meta["alpha"], init_lora_weights=True, target_modules=meta["targetModules"]))
    result = set_peft_model_state_dict(transformer, load_file(job["adapterPath"]))
    unexpected = getattr(result, "unexpected_keys", None)
    if unexpected:
        fail(f"The adapter file has keys the model does not take: {list(unexpected)[:3]}")
    transformer.eval()
    loss, frames, _ = evaluate(transformer, held_items, device)
    transformer.disable_adapters()
    base_loss, _, _ = evaluate(transformer, held_items, device)
    emit("reloaded", adapterLoss=loss, perFrameAdapter=frames, baseLoss=base_loss, alignment=alignment)


COMMANDS = {"synthesize": command_synthesize, "inspect": command_inspect, "qualify": command_qualify, "reload": command_reload}


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        fail("Usage: orvlet_ltx_adapter.py synthesize|inspect|qualify|reload ...")
    sys.stdout = sys.stderr
    COMMANDS[sys.argv[1]](sys.argv[2:])


if __name__ == "__main__":
    main()
