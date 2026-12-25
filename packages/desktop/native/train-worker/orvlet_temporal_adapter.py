# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Temporal video/audio adapter qualification worker (specs/train-temporal-adapters-v153-row-1560.md).

Runs a REAL, small MLX LoRA training of a temporal denoiser on frame-aligned clip bundles and
measures what the row's gate asks for: held-out loss on clips the adapter never saw, frame/time/audio
alignment, and the behavior of the adapter after it is saved and reloaded into a freshly built model.

The route is Orvlet's own reference checkpoint (a tiny deterministic temporal denoiser that this
worker pretrains on a different motion family). It is NOT a public video checkpoint: it qualifies
the admission, alignment, training and reload machinery on this Mac, not LTX or any other model.

Subcommands (one JSON object per line on stdout, everything else on stderr):
  synthesize <outDir> <seed> <trainCount> <heldoutCount> [family]   write licensed synthetic clips + manifest
  qualify <job.json>                                               pretrain base, train adapter, evaluate
  reload <job.json>                                                 rebuild from base file + adapter file, evaluate

Nothing here reaches the network. Only numpy and mlx are imported.
"""

import hashlib
import json
import math
import os
import sys
import time

PROTOCOL = 1
ROUTE_ID = "orvlet/reference-temporal-denoiser-v1"
CONTAINER = "npz-raw-v1"
AUDIO_ENCODER = "orvlet-frame-aligned-audio-features-v1"
VIDEO_ENCODER = "orvlet-raw-latent-v1"
AUDIO_FEATURES = 4
HIDDEN = 48
SIDE = 8
_stdout = sys.stdout


def emit(event, **fields):
    fields["event"] = event
    _stdout.write(json.dumps(fields, separators=(",", ":")) + "\n")
    _stdout.flush()


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fail(message, code=2):
    emit("failed", message=message)
    sys.stderr.write(message + "\n")
    sys.exit(code)


# ---------------------------------------------------------------- synthetic licensed clips

def make_clip(rng, family, frames, fps, sample_rate):
    import numpy as np

    spf = sample_rate // fps
    steps = np.arange(frames)
    amp = np.clip(0.55 + 0.4 * np.sin(rng.uniform(0, 6.28) + steps * rng.uniform(0.5, 1.4)), 0.15, 1.0)
    base = rng.uniform(1.5, 5.5)
    if family == "horizontal":
        xs = 1.0 + steps * 5.0 / max(frames - 1, 1)
        ys = np.full(frames, base)
    else:  # "vertical": the adaptation target
        xs = np.full(frames, base)
        ys = 1.0 + steps * 5.0 / max(frames - 1, 1)
    grid = np.arange(SIDE, dtype=np.float32)
    video = np.zeros((frames, SIDE, SIDE, 1), dtype=np.float32)
    for index in range(frames):
        dy = (grid[:, None] - ys[index]) ** 2
        dx = (grid[None, :] - xs[index]) ** 2
        video[index, :, :, 0] = amp[index] * np.exp(-(dx + dy) / 1.6)
    t = np.arange(frames * spf) / sample_rate
    envelope = np.repeat(amp, spf)
    audio = (envelope * np.sin(2 * np.pi * 60.0 * t)).astype(np.float32)
    pts = np.round(steps * 1000.0 / fps).astype(np.int32)
    return (np.clip(video * 255.0, 0, 255).astype(np.uint8)), audio, pts


def command_synthesize(args):
    import numpy as np

    out_dir, seed, train_count, heldout_count = args[0], int(args[1]), int(args[2]), int(args[3])
    family = args[4] if len(args) > 4 else "vertical"
    frames, fps, sample_rate = 8, 8, 800
    os.makedirs(out_dir, exist_ok=True)
    rng = np.random.default_rng(seed)
    clips = []
    for split, count in (("train", train_count), ("heldout", heldout_count)):
        for index in range(count):
            video, audio, pts = make_clip(rng, family, frames, fps, sample_rate)
            name = f"{split}-{index:03d}.npz"
            path = os.path.join(out_dir, name)
            np.savez(path, video=video, audio=audio, pts_ms=pts)
            clips.append(
                {
                    "id": f"{split}-{index:03d}",
                    "path": path,
                    "sha256": sha256_file(path),
                    "split": split,
                    "license": "CC0-1.0",
                    "trainingPermitted": True,
                    "containsPeople": False,
                    "consentedSubjects": False,
                    "container": CONTAINER,
                    "frames": frames,
                    "fps": fps,
                    "width": SIDE,
                    "height": SIDE,
                    "audio": {"sampleRate": sample_rate, "samples": frames * (sample_rate // fps)},
                    "provenance": "Generated procedurally by orvlet_temporal_adapter.py synthesize; no third-party content.",
                }
            )
    emit("synthesized", count=len(clips), outDir=out_dir)
    manifest = os.path.join(out_dir, "manifest.json")
    with open(manifest, "w", encoding="utf-8") as handle:
        json.dump({"clips": clips}, handle, indent=1)
    emit("completed", manifest=manifest)


# ---------------------------------------------------------------- data

def audio_features(audio, frames, spf):
    import numpy as np

    chunks = audio.reshape(frames, spf)
    rms = np.sqrt(np.mean(chunks**2, axis=1)) * 2.0
    mean_abs = np.mean(np.abs(chunks), axis=1) * 2.0
    signs = np.signbit(chunks)
    zcr = np.mean(signs[:, 1:] != signs[:, :-1], axis=1) * 4.0
    peak = np.max(np.abs(chunks), axis=1)
    return np.stack([rms, mean_abs, zcr, peak], axis=1).astype(np.float32)


def refuse_unframed_archive(entry):
    """A clip bundle is exactly the zip np.savez writes: local headers from byte 0, then the central directory,
    then the 22-byte end record with no comment. Prefix or trailing bytes (even under a recomputed hash) are refused."""
    size = os.path.getsize(entry["path"])
    with open(entry["path"], "rb") as handle:
        head = handle.read(4)
        handle.seek(max(0, size - 22))
        tail = handle.read(22)
    if head != b"PK\x03\x04" or len(tail) != 22 or tail[:4] != b"PK\x05\x06":
        fail(f"Clip {entry['id']} is not a plain npz archive (unexpected bytes before or after the archive).")
    directory_size = int.from_bytes(tail[12:16], "little")
    directory_offset = int.from_bytes(tail[16:20], "little")
    comment = int.from_bytes(tail[20:22], "little")
    if comment != 0 or directory_offset + directory_size != size - 22:
        fail(f"Clip {entry['id']} has bytes outside its npz archive structure.")


def load_clip(entry):
    import numpy as np

    if sha256_file(entry["path"]) != entry["sha256"]:
        fail(f"Clip {entry['id']} changed since it was admitted (hash mismatch).")
    refuse_unframed_archive(entry)
    with np.load(entry["path"], allow_pickle=False) as bundle:
        video = bundle["video"].astype(np.float32) / 255.0
        audio = bundle["audio"].astype(np.float32)
        pts = bundle["pts_ms"].astype(np.int64)
    frames, fps = entry["frames"], entry["fps"]
    if video.shape != (frames, entry["height"], entry["width"], 1):
        fail(f"Clip {entry['id']} video shape {video.shape} does not match its manifest.")
    spf = entry["audio"]["sampleRate"] // fps
    if audio.shape != (frames * spf,):
        fail(f"Clip {entry['id']} has {audio.shape[0]} audio samples for {frames} frames at {spf} per frame.")
    expected = [round(i * 1000.0 / fps) for i in range(frames)]
    if [int(v) for v in pts] != expected:
        fail(f"Clip {entry['id']} frame times {pts.tolist()} do not match {fps} fps.")
    return {
        "video": video.reshape(frames, -1),
        "audio": audio_features(audio, frames, spf),
        "time": (pts.astype(np.float32) / 1000.0),
    }


def stack(clips):
    import numpy as np

    return (
        np.stack([c["video"] for c in clips]),
        np.stack([c["audio"] for c in clips]),
        np.stack([c["time"] for c in clips]),
    )


# ---------------------------------------------------------------- model

def init_base(seed):
    import mlx.core as mx

    key = mx.random.key(seed)
    keys = mx.random.split(key, 12)
    f = SIDE * SIDE

    def lin(k, i, o):
        return {"w": mx.random.normal((i, o), key=k) * (1.0 / math.sqrt(i)), "b": mx.zeros((o,))}

    return {
        "inp": lin(keys[0], f, HIDDEN),
        "time": lin(keys[1], 3, HIDDEN),
        "audio": lin(keys[2], AUDIO_FEATURES, HIDDEN),
        "mlp1": lin(keys[3], HIDDEN, HIDDEN * 2),
        "mlp2": lin(keys[4], HIDDEN * 2, HIDDEN),
        "q": lin(keys[5], HIDDEN, HIDDEN),
        "k": lin(keys[6], HIDDEN, HIDDEN),
        "v": lin(keys[7], HIDDEN, HIDDEN),
        "o": lin(keys[8], HIDDEN, HIDDEN),
        "out": lin(keys[9], HIDDEN, f),
    }


def flat_base(base):
    return {f"{name}.{leaf}": value for name, group in base.items() for leaf, value in group.items()}


def unflat_base(flat):
    base = {}
    for key, value in flat.items():
        name, leaf = key.split(".")
        base.setdefault(name, {})[leaf] = value
    return base


LORA_TARGETS = ("q", "k", "v", "o")


def apply_linear(group, x, adapter, name, scale):
    y = x @ group["w"] + group["b"]
    if adapter is not None and name in adapter:
        y = y + scale * ((x @ adapter[name]["a"]) @ adapter[name]["b"])
    return y


def forward(base, adapter, scale, noisy, times, audio, sigma):
    import mlx.core as mx

    batch, frames, _ = noisy.shape
    sigma_col = mx.broadcast_to(sigma.reshape(batch, 1, 1), (batch, frames, 1))
    time_in = mx.concatenate([mx.sin(2 * math.pi * times[..., None]), mx.cos(2 * math.pi * times[..., None]), sigma_col], axis=-1)
    h = apply_linear(base["inp"], noisy, None, "inp", scale)
    h = h + apply_linear(base["time"], time_in, None, "time", scale) + apply_linear(base["audio"], audio, None, "audio", scale)
    m = mx.maximum(apply_linear(base["mlp1"], h, None, "mlp1", scale), 0.0)
    h = h + apply_linear(base["mlp2"], m, None, "mlp2", scale)
    q = apply_linear(base["q"], h, adapter, "q", scale)
    k = apply_linear(base["k"], h, adapter, "k", scale)
    v = apply_linear(base["v"], h, adapter, "v", scale)
    scores = (q @ k.transpose(0, 2, 1)) / math.sqrt(HIDDEN)
    weights = mx.softmax(scores, axis=-1)
    h = h + apply_linear(base["o"], weights @ v, adapter, "o", scale)
    return apply_linear(base["out"], h, None, "out", scale)


def denoise_loss(params, base, scale, video, audio, times, key, sigma_low=0.3, sigma_high=0.7, per_frame=False, is_adapter=True):
    import mlx.core as mx

    batch = video.shape[0]
    k1, k2 = mx.random.split(key)
    sigma = mx.random.uniform(low=sigma_low, high=sigma_high, shape=(batch,), key=k1)
    noise = mx.random.normal(video.shape, key=k2)
    noisy = video + sigma.reshape(batch, 1, 1) * noise
    adapter = params if is_adapter else None
    prediction = forward(base, adapter, scale, noisy, times, audio, sigma)
    error = (prediction - video) ** 2
    if per_frame:
        return mx.mean(error, axis=(0, 2))
    return mx.mean(error)


def param_digest(arrays):
    import numpy as np

    digest = hashlib.sha256()
    for name in sorted(arrays):
        digest.update(name.encode())
        digest.update(np.asarray(arrays[name], dtype=np.float32).tobytes())
    return digest.hexdigest()


def evaluate(base, adapter, scale, video, audio, times, seed=1234):
    import mlx.core as mx

    key = mx.random.key(seed)
    total = 0.0
    sigma = 0.5
    k1, k2 = mx.random.split(key)
    noise = mx.random.normal(video.shape, key=k2)
    noisy = video + sigma * noise
    sig = mx.full((video.shape[0],), sigma)
    prediction = forward(base, adapter, scale, noisy, times, audio, sig)
    error = (prediction - video) ** 2
    mx.eval(error)
    per_frame = mx.mean(error, axis=(0, 2))
    total = mx.mean(error)
    mx.eval(per_frame, total)
    return float(total.item()), [float(v) for v in per_frame.tolist()]


def adapter_from_flat(flat):
    adapter = {}
    for key, value in flat.items():
        name, leaf = key.split(".")
        adapter.setdefault(name, {})[leaf] = value
    return adapter


def adapter_to_flat(adapter):
    return {f"{name}.{leaf}": value for name, group in adapter.items() for leaf, value in group.items()}


def train_adam(params, loss_fn, steps, lr, batch_size, count, seed, tag, report_every):
    import mlx.core as mx
    import mlx.optimizers as optim
    import numpy as np

    optimizer = optim.AdamW(learning_rate=lr, weight_decay=0.0, bias_correction=True)
    grad_fn = mx.value_and_grad(loss_fn)
    rng = np.random.default_rng(seed)
    last = None
    for step in range(1, steps + 1):
        indices = rng.integers(0, count, size=batch_size)
        key = mx.random.key(seed * 1_000_003 + step)
        loss, grads = grad_fn(params, indices, key)
        params = optimizer.apply_gradients(grads, params)
        mx.eval(params, optimizer.state, loss)
        last = float(loss.item())
        if step % report_every == 0 or step == steps:
            emit("step", phase=tag, step=step, steps=steps, loss=round(last, 6))
    return params, last


# ---------------------------------------------------------------- commands

def read_job(path):
    with open(path, "r", encoding="utf-8") as handle:
        job = json.load(handle)
    if job.get("protocol") != PROTOCOL:
        fail("Unsupported job protocol.")
    return job


def split_clips(job):
    train = [c for c in job["clips"] if c["split"] == "train"]
    held = [c for c in job["clips"] if c["split"] == "heldout"]
    if not train or not held:
        fail("The job needs train and held-out clips.")
    return train, held


def pretrain_base(out_dir, seed, steps):
    """Deterministic pretraining on the *other* motion family so the adapter has something to adapt."""
    import mlx.core as mx
    import numpy as np

    from_dir = os.path.join(out_dir, "base-pretrain-clips")
    os.makedirs(from_dir, exist_ok=True)
    rng = np.random.default_rng(seed + 17)
    clips = []
    for _ in range(48):
        video, audio, pts = make_clip(rng, "horizontal", 8, 8, 800)
        clips.append(
            {
                "video": (video.astype(np.float32) / 255.0).reshape(8, -1),
                "audio": audio_features(audio, 8, 100),
                "time": pts.astype(np.float32) / 1000.0,
            }
        )
    video, audio, times = stack(clips)
    video, audio, times = mx.array(video), mx.array(audio), mx.array(times)
    base = init_base(seed)

    def loss_fn(params, indices, key):
        idx = mx.array(indices)
        return denoise_loss(None, params, 0.0, video[idx], audio[idx], times[idx], key, is_adapter=False)

    import mlx.optimizers as optim

    optimizer = optim.AdamW(learning_rate=3e-3, weight_decay=0.0, bias_correction=True)
    grad_fn = mx.value_and_grad(loss_fn)
    gen = np.random.default_rng(seed)
    loss_value = None
    for step in range(1, steps + 1):
        indices = gen.integers(0, 48, size=16)
        key = mx.random.key(seed * 7 + step)
        loss, grads = grad_fn(base, indices, key)
        base = optimizer.apply_gradients(grads, base)
        mx.eval(base, optimizer.state, loss)
        loss_value = float(loss.item())
    emit("base", steps=steps, finalLoss=round(loss_value, 6))
    return base


def command_qualify(args):
    import mlx.core as mx
    import numpy as np

    job = read_job(args[0])
    out_dir = job["outDir"]
    os.makedirs(out_dir, exist_ok=True)
    seed = int(job["seed"])
    rank, steps, lr, batch_size = int(job["rank"]), int(job["steps"]), float(job["learningRate"]), int(job["batchSize"])
    scale = float(job.get("scale", 1.0))
    started = time.time()
    train_entries, held_entries = split_clips(job)
    train_clips = [load_clip(e) for e in train_entries]
    held_clips = [load_clip(e) for e in held_entries]
    emit(
        "dataset",
        train=len(train_clips),
        heldout=len(held_clips),
        frames=train_entries[0]["frames"],
        fps=train_entries[0]["fps"],
        audioSamplesPerFrame=train_entries[0]["audio"]["sampleRate"] // train_entries[0]["fps"],
    )
    base_path = os.path.join(out_dir, "base.safetensors")
    base = pretrain_base(out_dir, seed, int(job.get("pretrainSteps", 500)))
    mx.save_safetensors(base_path, flat_base(base))
    base_sha = sha256_file(base_path)
    base_digest_before = param_digest({k: np.array(v) for k, v in flat_base(base).items()})

    tv, ta, tt = (mx.array(a) for a in stack(train_clips))
    hv, ha, ht = (mx.array(a) for a in stack(held_clips))

    keys = mx.random.split(mx.random.key(seed + 99), len(LORA_TARGETS))
    adapter = {
        name: {
            "a": mx.random.normal((HIDDEN, rank), key=k) * (1.0 / math.sqrt(HIDDEN)),
            "b": mx.zeros((rank, HIDDEN)),
        }
        for name, k in zip(LORA_TARGETS, keys)
    }
    base_loss, base_frames = evaluate(base, None, scale, hv, ha, ht)
    zero_loss, _ = evaluate(base, adapter, scale, hv, ha, ht)
    emit("baseline", heldoutLoss=round(base_loss, 6), zeroAdapterLoss=round(zero_loss, 6))

    def loss_fn(params, indices, key):
        idx = mx.array(indices)
        return denoise_loss(params, base, scale, tv[idx], ta[idx], tt[idx], key)

    adapter, final_train = train_adam(adapter, loss_fn, steps, lr, batch_size, len(train_clips), seed, "adapter", max(steps // 10, 1))
    mx.eval(adapter)
    tuned_loss, tuned_frames = evaluate(base, adapter, scale, hv, ha, ht)

    # Alignment controls on held-out clips: the audio shifted by three frames and the frame times reversed.
    shifted_audio = mx.concatenate([ha[:, 3:, :], ha[:, :3, :]], axis=1)
    misaligned_loss, _ = evaluate(base, adapter, scale, hv, shifted_audio, ht)
    reversed_loss, _ = evaluate(base, adapter, scale, hv, ha, ht[:, ::-1])

    adapter_path = os.path.join(out_dir, "adapter.safetensors")
    mx.save_safetensors(adapter_path, adapter_to_flat(adapter))
    adapter_sha = sha256_file(adapter_path)
    base_digest_after = param_digest({k: np.array(v) for k, v in flat_base(base).items()})
    meta = {
        "format": "orvlet.temporal-adapter",
        "version": 1,
        "route": ROUTE_ID,
        "baseSHA256": base_sha,
        "adapterSHA256": adapter_sha,
        "rank": rank,
        "scale": scale,
        "targets": list(LORA_TARGETS),
        "frames": train_entries[0]["frames"],
        "fps": train_entries[0]["fps"],
        "encoders": {"video": VIDEO_ENCODER, "audio": AUDIO_ENCODER},
        "trainClipSHA256": sorted(c["sha256"] for c in train_entries),
    }
    with open(os.path.join(out_dir, "adapter.json"), "w", encoding="utf-8") as handle:
        json.dump(meta, handle, indent=1)

    # Reload into a freshly built model from the two files on disk; compare with the in-memory result.
    reloaded = reload_from_files(base_path, adapter_path, meta, hv, ha, ht)
    report = {
        "format": "orvlet.temporal-adapter-qualification",
        "version": 1,
        "route": ROUTE_ID,
        "baseSHA256": base_sha,
        "adapterSHA256": adapter_sha,
        "trainClips": len(train_clips),
        "heldoutClips": len(held_clips),
        "frames": train_entries[0]["frames"],
        "fps": train_entries[0]["fps"],
        "rank": rank,
        "steps": steps,
        "finalTrainLoss": round(final_train, 6),
        "heldout": {
            "baseLoss": base_loss,
            "adapterLoss": tuned_loss,
            "zeroInitAdapterLoss": zero_loss,
            "improvement": (base_loss - tuned_loss) / base_loss if base_loss > 0 else 0.0,
            "perFrameBase": base_frames,
            "perFrameAdapter": tuned_frames,
        },
        "alignment": {
            "alignedAudioLoss": tuned_loss,
            "audioShiftedByThreeFramesLoss": misaligned_loss,
            "reversedFrameTimesLoss": reversed_loss,
            "audioSamplesPerFrame": train_entries[0]["audio"]["sampleRate"] // train_entries[0]["fps"],
        },
        "reload": reloaded,
        "baseParametersUnchanged": base_digest_before == base_digest_after,
        "trainableParameters": int(sum(int(np.prod(np.array(v).shape)) for v in adapter_to_flat(adapter).values())),
        "frozenParameters": int(sum(int(np.prod(np.array(v).shape)) for v in flat_base(base).values())),
        "device": str(mx.default_device()),
        "seconds": round(time.time() - started, 3),
    }
    report_path = os.path.join(out_dir, "report.json")
    with open(report_path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=1)
    emit("completed", report=report_path, adapter=adapter_path, base=base_path)


def reload_from_files(base_path, adapter_path, meta, hv, ha, ht):
    import mlx.core as mx

    if sha256_file(base_path) != meta["baseSHA256"]:
        fail("The base checkpoint does not match the checkpoint this adapter was trained on.")
    if sha256_file(adapter_path) != meta["adapterSHA256"]:
        fail("The adapter file changed since it was recorded.")
    base = unflat_base(mx.load(base_path))
    adapter = adapter_from_flat(mx.load(adapter_path))
    loss, frames = evaluate(base, adapter, float(meta["scale"]), hv, ha, ht)
    base_loss, _ = evaluate(base, None, float(meta["scale"]), hv, ha, ht)
    return {"adapterLoss": loss, "baseLoss": base_loss, "perFrameAdapter": frames, "adapterChangesOutput": abs(loss - base_loss) > 1e-9}


def command_reload(args):
    import mlx.core as mx

    job = read_job(args[0])
    train, held = split_clips(job)
    hv, ha, ht = (mx.array(a) for a in stack([load_clip(e) for e in held]))
    with open(job["adapterMeta"], "r", encoding="utf-8") as handle:
        meta = json.load(handle)
    result = reload_from_files(job["basePath"], job["adapterPath"], meta, hv, ha, ht)
    emit("reloaded", **result)


def main():
    if len(sys.argv) < 2:
        fail("Usage: orvlet_temporal_adapter.py <synthesize|qualify|reload> ...")
    for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE"):
        os.environ[key] = "1"
    command, args = sys.argv[1], sys.argv[2:]
    if command == "synthesize":
        command_synthesize(args)
    elif command == "qualify":
        command_qualify(args)
    elif command == "reload":
        command_reload(args)
    else:
        fail(f"Unknown command {command}.")


if __name__ == "__main__":
    main()
