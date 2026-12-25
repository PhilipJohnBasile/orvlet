// Embedded so the bundled CLI can write it next to each job (specs/audio-editing-and-separation.md).
// Python source of the local separation/restoration helper. It is hashed into every job record.
export const AUDIO_HELPER_SOURCE = String.raw`# Orvlet audio separation helper (specs/audio-editing-and-separation.md). Reads raw little-endian
# float32 interleaved PCM, writes the same layout. One JSON object per stdout line.
import argparse, hashlib, json, sys, time
import numpy as np


def emit(**kw):
    sys.stdout.write(json.dumps(kw) + "\n")
    sys.stdout.flush()


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def separate(args, audio):
    import mlx.core as mx
    from mlx_audio.sts.models.mel_roformer.model import MelRoFormer

    model = MelRoFormer.from_pretrained(args.model_dir)
    chunk = int(model.config.chunk_size)
    step = chunk // 2
    n = audio.shape[1]
    out = np.zeros_like(audio)
    wsum = np.zeros(n, dtype=np.float32)
    win = np.sin(np.pi * (np.arange(chunk) + 0.5) / chunk).astype(np.float32) ** 2
    starts = list(range(0, max(n - chunk, 0) + 1, step))
    if starts[-1] + chunk < n:
        starts.append(n - chunk if n > chunk else 0)
    emit(event="plan", chunkSamples=chunk, stepSamples=step, chunks=len(starts), samples=n)
    for i, s in enumerate(starts):
        seg = audio[:, s : s + chunk]
        pad = chunk - seg.shape[1]
        if pad > 0:
            seg = np.pad(seg, ((0, 0), (0, pad)))
        y = model(mx.array(seg[None].astype(np.float32)))
        mx.eval(y)
        y = np.array(y)[0][:, : chunk - pad]
        w = win[: chunk - pad].copy()
        if s == 0:
            w[: chunk // 4] = 1.0
        if s + chunk >= n:
            w[-(chunk // 4):] = 1.0
        out[:, s : s + chunk - pad] += y * w
        wsum[s : s + chunk - pad] += w
        emit(event="chunk", index=i, start=s, end=s + chunk - pad)
    out /= np.maximum(wsum, 1e-6)
    return out


def denoise(args, audio):
    from mlx_audio.sts.models.deepfilternet.model import DeepFilterNetModel

    model = DeepFilterNetModel.from_pretrained(args.model_dir, subfolder=None)
    chans = [model.enhance_array(audio[c]) for c in range(audio.shape[0])]
    n = audio.shape[1]
    emit(event="plan", chunkSamples=n, stepSamples=n, chunks=1, samples=n)
    out = np.stack([np.asarray(c, dtype=np.float32)[:n] for c in chans])
    emit(event="chunk", index=0, start=0, end=n)
    return out


def separate_text(args, audio):
    # SAM-Audio (text-guided): mono 48 kHz in, the target named by the query out. The residual is
    # derived exactly by the CLI, so the model's own residual is not used.
    import mlx.core as mx
    from mlx_audio.sts.models.sam_audio import SAMAudio, SAMAudioProcessor

    processor = SAMAudioProcessor.from_pretrained(args.model_dir)
    model = SAMAudio.from_pretrained(args.model_dir)
    n = audio.shape[1]
    mono = audio.mean(axis=0).astype(np.float32)
    long = n > 48000 * 12
    emit(event="plan", chunkSamples=(48000 * 10 if long else n), stepSamples=(48000 * 7 if long else n), chunks=1, samples=n, query=args.query)
    batch = processor(descriptions=[args.query], audios=[mono])
    if long:
        result = model.separate_long(audios=batch.audios, descriptions=batch.descriptions, chunk_seconds=10.0, overlap_seconds=3.0, anchor_ids=batch.anchor_ids, anchor_alignment=batch.anchor_alignment, ode_decode_chunk_size=50, seed=1568)
    else:
        result = model.separate(audios=batch.audios, descriptions=batch.descriptions, sizes=batch.sizes, anchor_ids=batch.anchor_ids, anchor_alignment=batch.anchor_alignment, ode_decode_chunk_size=50)
    target = result.target[0] if isinstance(result.target, list) else result.target[0]
    mx.eval(target)
    y = np.array(target, dtype=np.float32).reshape(-1)
    out = np.zeros((1, n), dtype=np.float32)
    out[0, : min(n, y.shape[0])] = y[:n]
    emit(event="chunk", index=0, start=0, end=n)
    return out


def separate_stems(args, audio):
    # HTDemucs v4 (Meta, MIT): 44.1 kHz stereo in, four stems; the requested one is the target.
    from pathlib import Path
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    torch.manual_seed(1568)
    model = get_model("htdemucs", repo=Path(args.model_dir))
    model.eval()
    sources = list(model.sources)
    if args.stem not in sources:
        raise SystemExit("stem %s is not one of %s" % (args.stem, ",".join(sources)))
    n = audio.shape[1]
    # get_model returns a bag of models; each carries its own training segment length.
    segment = float(getattr(model, "segment", None) or max(float(m.segment) for m in model.models))
    emit(event="plan", chunkSamples=int(segment * model.samplerate), stepSamples=int(segment * model.samplerate * 0.75), chunks=1, samples=n, sources=sources)
    wav = torch.from_numpy(audio.astype(np.float32))
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    with torch.no_grad():
        stems = apply_model(model, ((wav - mean) / std)[None], device="cpu", shifts=0, split=True, overlap=0.25, progress=False)[0]
    stems = stems * std + mean
    emit(event="chunk", index=0, start=0, end=n)
    return stems[sources.index(args.stem)].numpy().astype(np.float32)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--task", choices=["separate", "denoise", "separate-text", "separate-stems"], required=True)
    p.add_argument("--model-dir", required=True)
    p.add_argument("--weights", required=True)
    p.add_argument("--input", required=True)
    p.add_argument("--output", required=True)
    p.add_argument("--channels", type=int, required=True)
    p.add_argument("--query", default="")
    p.add_argument("--stem", default="")
    a = p.parse_args()
    raw = np.fromfile(a.input, dtype="<f4")
    audio = raw.reshape(-1, a.channels).T.copy()
    emit(event="start", weightsSha256=sha256(a.weights), samples=int(audio.shape[1]))
    t = time.time()
    tasks = {"separate": separate, "denoise": denoise, "separate-text": separate_text, "separate-stems": separate_stems}
    out = tasks[a.task](a, audio)
    out.T.astype("<f4").tofile(a.output)
    emit(event="done", seconds=round(time.time() - t, 3))


main()
`;
