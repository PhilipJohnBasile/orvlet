# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Audio adapter worker (row 1558): LoRA fine-tuning of a Whisper-family speech recognizer.

Only the commands below exist. The worker runs offline, never writes provenance (Main does), and
reads only the local model directory and the staged split files Main hands it:

  probe                                  report package versions, no model load
  train    --model D --train F --out D   train a LoRA adapter, write adapters.safetensors
  fuse     --model D --adapter D --out D merge the adapter into a standalone model directory
  evaluate --model D --split F [--adapter D]   greedy-decode a split, report WER

A split file is JSONL with one {"id", "audio", "text"} object per line (absolute audio path).
"""
import argparse
import hashlib
import json
import math
import os
import random
import shutil
import sys
import time
import unicodedata

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

WORKER_VERSION = 1
SAMPLE_RATE = 16000
N_SAMPLES = 30 * SAMPLE_RATE
LORA_KEYS = ("lora_a", "lora_b")
SIDE_FILES = (
    "config.json", "generation_config.json", "preprocessor_config.json", "tokenizer.json",
    "tokenizer_config.json", "vocab.json", "merges.txt", "added_tokens.json",
    "special_tokens_map.json", "normalizer.json",
)


REPORT_PATH = None


def emit(obj):
    """Write the full result to --report when given; stdout always gets a one-line summary."""
    if REPORT_PATH:
        with open(REPORT_PATH, "w", encoding="utf-8") as f:
            json.dump(obj, f, sort_keys=True)
        summary = {k: v for k, v in obj.items() if k != "evaluation"}
        if "evaluation" in obj:
            summary["evaluation"] = {k: v for k, v in obj["evaluation"].items() if k != "hypotheses"}
        obj = summary
    sys.stdout.write("\n" + json.dumps(obj, sort_keys=True) + "\n")
    sys.stdout.flush()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_split(path):
    rows = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def inspect_file(path):
    """Container, sample rate and channel count as stored in the file (no decoding, no resampling)."""
    import miniaudio

    info = miniaudio.get_file_info(path)
    name = info.file_format.name.lower()
    container = {"vorbis": "ogg"}.get(name, name)
    return {
        "container": container,
        "sampleRateHz": int(info.sample_rate),
        "channels": int(info.nchannels),
        "durationSec": float(info.duration),
        "numFrames": int(info.num_frames),
    }


def wav_truncation(path):
    """Return a message when a RIFF/WAVE file's data chunk declares more bytes than the file holds."""
    import struct

    size = os.path.getsize(path)
    with open(path, "rb") as f:
        head = f.read(12)
        if len(head) < 12 or head[:4] not in (b"RIFF", b"RF64") or head[8:12] != b"WAVE":
            return None
        offset = 12
        while offset + 8 <= size:
            f.seek(offset)
            chunk = f.read(8)
            if len(chunk) < 8:
                return None
            name, declared = chunk[:4], struct.unpack("<I", chunk[4:])[0]
            if name == b"data":
                if declared in (0, 0xFFFFFFFF):
                    return None
                available = size - (offset + 8)
                if declared > available:
                    return "truncated: the data chunk declares %d bytes but the file holds %d" % (declared, available)
                return None
            offset += 8 + declared + (declared & 1)
    return None


def verify_decodable(path, info):
    """Fully decode one file and compare with its header; returns an error string or None.

    A file that cannot be opened, decodes to nothing, or (FLAC/WAV) decodes to fewer frames than its
    header declares is undecodable, whatever its digest says.
    """
    import miniaudio

    try:
        decoded = miniaudio.decode_file(
            path,
            output_format=miniaudio.SampleFormat.FLOAT32,
            nchannels=info["channels"],
            sample_rate=info["sampleRateHz"],
        )
    except Exception as exc:  # noqa: BLE001
        return "decoding failed: %s" % (exc,)
    frames = len(decoded.samples) // max(1, info["channels"])
    if frames == 0:
        return "the file decodes to no audio"
    if info["container"] == "wav":
        problem = wav_truncation(path)
        if problem:
            return problem
    declared = info.get("numFrames") or 0
    if info["container"] in ("flac", "wav") and declared and frames < declared:
        return "truncated: decodes to %d of %d frames its header declares" % (frames, declared)
    return None


def load_audio(path):
    """Decode at the file's own rate and channel count; anything but 16 kHz mono is an error."""
    import numpy as np
    import miniaudio

    actual = inspect_file(path)
    if actual["sampleRateHz"] != SAMPLE_RATE or actual["channels"] != 1:
        raise ValueError(
            "%s is %d Hz with %d channel(s); the route needs %d Hz mono and never resamples or downmixes silently"
            % (os.path.basename(path), actual["sampleRateHz"], actual["channels"], SAMPLE_RATE)
        )
    d = miniaudio.decode_file(
        path,
        output_format=miniaudio.SampleFormat.FLOAT32,
        nchannels=actual["channels"],
        sample_rate=actual["sampleRateHz"],
    )
    return np.array(d.samples, dtype=np.float32)


def mel_for(path, mx):
    from mlx_audio.stt.models.whisper.audio import log_mel_spectrogram

    audio = load_audio(path)
    if audio.shape[0] > N_SAMPLES:
        audio = audio[:N_SAMPLES]
    return log_mel_spectrogram(mx.array(audio), n_mels=80, padding=N_SAMPLES - audio.shape[0])


# ----- LoRA -----
def make_lora_class(mx, nn):
    class LoRALinear(nn.Module):
        def __init__(self, base, rank, scale, seed):
            super().__init__()
            self.base = base
            out_dim, in_dim = base.weight.shape
            bound = 1.0 / math.sqrt(in_dim)
            key = mx.random.key(seed)
            self.lora_a = mx.random.uniform(low=-bound, high=bound, shape=(in_dim, rank), key=key)
            self.lora_b = mx.zeros((rank, out_dim))
            self.scale = scale

        def __call__(self, x):
            y = self.base(x)
            z = (x.astype(self.lora_a.dtype) @ self.lora_a) @ self.lora_b
            return y + (self.scale * z).astype(y.dtype)

        def fused_weight(self):
            delta = (self.scale * (self.lora_a @ self.lora_b)).T
            return self.base.weight + delta.astype(self.base.weight.dtype)

    return LoRALinear


def attention_modules(model):
    for stack_name in ("encoder", "decoder"):
        stack = getattr(model, stack_name)
        for i, block in enumerate(stack.blocks):
            yield f"{stack_name}.blocks.{i}.attn", block.attn
            if getattr(block, "cross_attn", None) is not None:
                yield f"{stack_name}.blocks.{i}.cross_attn", block.cross_attn


def apply_lora(model, mx, nn, rank, alpha, seed):
    cls = make_lora_class(mx, nn)
    count = 0
    for _, attn in attention_modules(model):
        for name in ("query", "value"):
            setattr(attn, name, cls(getattr(attn, name), rank, alpha / rank, seed + count))
            count += 1
    return count


def lora_modules(model):
    for name, attn in attention_modules(model):
        for sub in ("query", "value"):
            mod = getattr(attn, sub)
            if hasattr(mod, "lora_a"):
                yield f"{name}.{sub}", mod


def lora_state(model):
    state = {}
    for prefix, mod in lora_modules(model):
        state[f"{prefix}.lora_a"] = mod.lora_a
        state[f"{prefix}.lora_b"] = mod.lora_b
    return state


def load_base(model_dir, dtype_name):
    import mlx.core as mx
    from mlx_audio.stt import load

    model = load(model_dir)
    if dtype_name == "float32":
        import mlx.nn as nn

        def cast(path, mod):
            return None

        model.set_dtype(mx.float32)
    mx.eval(model.parameters())
    return model


def tokenizer_for(model):
    tok = model.get_tokenizer(language="en", task="transcribe")
    return tok


def prompt_tokens(tok):
    return list(tok.sot_sequence_including_notimestamps)


def normalise(text):
    text = unicodedata.normalize("NFKC", text).lower()
    out = []
    for ch in text:
        if ch.isalnum() or ch == "'":
            out.append(ch)
        else:
            out.append(" ")
    return " ".join("".join(out).split())


def edit_distance(a, b):
    prev = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        cur = [i]
        for j, y in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x != y)))
        prev = cur
    return prev[-1]


def clip_error_counts(ref, hyp):
    rn, hn = normalise(ref).split(), normalise(hyp).split()
    return {
        "referenceWords": len(rn),
        "normalizedErrors": edit_distance(rn, hn),
        "exactReferenceWords": len(ref.split()),
        "exactErrors": edit_distance(ref.split(), hyp.split()),
    }


def wer_counts(refs, hyps, norm):
    errors = words = 0
    for r, h in zip(refs, hyps):
        rw = (normalise(r) if norm else r).split()
        hw = (normalise(h) if norm else h).split()
        errors += edit_distance(rw, hw)
        words += len(rw)
    return errors, words


def greedy_decode(model, mel, tok, mx, max_new):
    audio_features = model.embed_audio(mel[None])
    seq = prompt_tokens(tok)
    eot = tok.eot
    out = []
    for _ in range(max_new):
        logits = model.logits(mx.array([seq]), audio_features)
        nxt = int(mx.argmax(logits[0, -1]).item())
        if nxt == eot:
            break
        seq.append(nxt)
        out.append(nxt)
    return tok.decode(out).strip() if out else ""


def evaluate_split(model, rows, tok, mx):
    refs, hyps, detail = [], [], []
    for row in rows:
        mel = mel_for(row["audio"], mx)
        ref_len = len(tok.encode(" " + row["text"]))
        hyp = greedy_decode(model, mel, tok, mx, max_new=min(120, ref_len * 2 + 8))
        refs.append(row["text"])
        hyps.append(hyp)
        detail.append({"id": row["id"], "hypothesis": hyp, **clip_error_counts(row["text"], hyp)})
    ne, nw = wer_counts(refs, hyps, True)
    ee, ew = wer_counts(refs, hyps, False)
    return {
        "clips": len(rows),
        "referenceWords": nw,
        "normalizedWordErrors": ne,
        "normalizedWer": ne / nw if nw else None,
        "exactWordErrors": ee,
        "exactWer": ee / ew if ew else None,
        "hypotheses": detail,
    }


# ----- commands -----
def cmd_probe(_args):
    info = {"worker": WORKER_VERSION, "python": sys.version.split()[0]}
    try:
        import importlib.metadata as md

        for pkg in ("mlx", "mlx-audio", "mlx-lm", "numpy", "miniaudio", "transformers"):
            try:
                info[pkg] = md.version(pkg)
            except md.PackageNotFoundError:
                info[pkg] = None
    except Exception as exc:  # pragma: no cover
        info["error"] = repr(exc)
    emit({"ok": True, "probe": info})


def cmd_inspect_audio(args):
    """Header facts for every clip plus a per-clip error for anything that is not fully decodable."""
    clips = {}
    errors = {}
    for row in read_split(args.split):
        try:
            info = inspect_file(row["audio"])
        except Exception as exc:  # noqa: BLE001
            errors[row["id"]] = "the header could not be read: %s" % (exc,)
            continue
        problem = verify_decodable(row["audio"], info)
        if problem:
            errors[row["id"]] = problem
            continue
        clips[row["id"]] = info
    emit({"ok": True, "clips": clips, "errors": errors})
    return 0


def cmd_train(args):
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten

    random.seed(args.seed)
    mx.random.seed(args.seed)
    model = load_base(args.model, "float32")
    tok = tokenizer_for(model)
    model.freeze()
    n_lora = apply_lora(model, mx, nn, args.rank, args.alpha, args.seed)
    for _, mod in lora_modules(model):
        mod.unfreeze(keys=list(LORA_KEYS), strict=False)
    trainable = sum(v.size for _, v in tree_flatten(model.trainable_parameters()))
    rows = read_split(args.train)
    if not rows:
        emit({"ok": False, "error": "empty training split"})
        return 2
    prompt = prompt_tokens(tok)
    examples = []
    for row in rows:
        ids = tok.encode(" " + row["text"])
        examples.append((mel_for(row["audio"], mx), prompt + ids + [tok.eot], len(prompt)))
    mx.eval([e[0] for e in examples])

    def loss_fn(mdl, mel, tokens, targets, mask):
        logits = mdl(mel, tokens)
        ce = nn.losses.cross_entropy(logits.astype(mx.float32), targets)
        return (ce * mask).sum() / mask.sum()

    opt = optim.Adam(learning_rate=args.learning_rate)
    loss_and_grad = nn.value_and_grad(model, loss_fn)
    steps_done = 0
    losses = []
    started = time.time()
    order = list(range(len(examples)))
    for epoch in range(args.epochs):
        random.shuffle(order)
        for start in range(0, len(order), args.batch_size):
            batch = [examples[i] for i in order[start : start + args.batch_size]]
            width = max(len(b[1]) for b in batch) - 1
            mel = mx.stack([b[0] for b in batch])
            toks, tgts, msk = [], [], []
            for _m, ids, plen in batch:
                inp, tgt = ids[:-1], ids[1:]
                m = [0.0] * (plen - 1) + [1.0] * (len(tgt) - (plen - 1))
                pad = width - len(inp)
                toks.append(inp + [tok.eot] * pad)
                tgts.append(tgt + [tok.eot] * pad)
                msk.append(m + [0.0] * pad)
            loss, grads = loss_and_grad(
                model, mel, mx.array(toks), mx.array(tgts), mx.array(msk)
            )
            opt.update(model, grads)
            mx.eval(model.parameters(), opt.state, loss)
            losses.append(float(loss.item()))
            steps_done += 1
    per = max(1, math.ceil(len(examples) / args.batch_size))
    os.makedirs(args.out, exist_ok=True)
    adapter_path = os.path.join(args.out, "adapters.safetensors")
    mx.save_safetensors(adapter_path, lora_state(model))
    config = {
        "orvletAudioAdapter": 1,
        "task": "speech-recognition",
        "rank": args.rank,
        "alpha": args.alpha,
        "targets": ["attn.query", "attn.value", "cross_attn.query", "cross_attn.value"],
        "modules": n_lora,
        "seed": args.seed,
    }
    with open(os.path.join(args.out, "adapter_config.json"), "w", encoding="utf-8") as f:
        json.dump(config, f, sort_keys=True)
    emit(
        {
            "ok": True,
            "steps": steps_done,
            "epochs": args.epochs,
            "trainableParameters": trainable,
            "firstLoss": losses[0],
            "lastLoss": losses[-1],
            "epochMeanLoss": [
                sum(losses[i : i + per]) / len(losses[i : i + per])
                for i in range(0, len(losses), per)
            ],
            "seconds": round(time.time() - started, 2),
            "adapterSha256": sha256_file(adapter_path),
            "config": config,
        }
    )
    return 0


def attach_adapter(model, adapter_dir, mx, nn):
    with open(os.path.join(adapter_dir, "adapter_config.json"), "r", encoding="utf-8") as f:
        cfg = json.load(f)
    apply_lora(model, mx, nn, cfg["rank"], cfg["alpha"], cfg.get("seed", 0))
    weights = mx.load(os.path.join(adapter_dir, "adapters.safetensors"))
    expected = lora_state(model)
    missing = sorted(set(expected) - set(weights))
    extra = sorted(set(weights) - set(expected))
    if missing or extra:
        raise ValueError(f"adapter keys mismatch: missing={missing[:3]} extra={extra[:3]}")
    for prefix, mod in lora_modules(model):
        a, b = weights[f"{prefix}.lora_a"], weights[f"{prefix}.lora_b"]
        if a.shape != mod.lora_a.shape or b.shape != mod.lora_b.shape:
            raise ValueError(f"adapter shape mismatch at {prefix}")
        mod.lora_a, mod.lora_b = a.astype(mx.float32), b.astype(mx.float32)
    mx.eval(model.parameters())
    return cfg


def cmd_evaluate(args):
    import mlx.core as mx
    import mlx.nn as nn

    model = load_base(args.model, "float32")
    tok = tokenizer_for(model)
    if args.adapter:
        attach_adapter(model, args.adapter, mx, nn)
    result = evaluate_split(model, read_split(args.split), tok, mx)
    emit({"ok": True, "evaluation": result, "adapter": bool(args.adapter)})
    return 0


def cmd_fuse(args):
    import mlx.core as mx
    import mlx.nn as nn

    model = load_base(args.model, "float32")
    attach_adapter(model, args.adapter, mx, nn)
    weights = {}
    from mlx.utils import tree_flatten

    fused_paths = {}
    for prefix, mod in lora_modules(model):
        fused_paths[f"{prefix}.weight"] = mod.fused_weight()
    for key, value in tree_flatten(model.parameters()):
        if ".lora_" in key:
            continue
        key = key.replace(".base.", ".")
        weights[key] = value
    weights.update(fused_paths)
    weights = {k: v.astype(mx.float16) for k, v in weights.items()}
    os.makedirs(args.out, exist_ok=True)
    mx.save_safetensors(os.path.join(args.out, "model.safetensors"), weights, {"format": "mlx"})
    for name in SIDE_FILES:
        src = os.path.join(args.model, name)
        if os.path.exists(src):
            shutil.copy2(src, os.path.join(args.out, name))
    emit({"ok": True, "fusedSha256": sha256_file(os.path.join(args.out, "model.safetensors"))})
    return 0


def main(argv):
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("probe")
    ia = sub.add_parser("inspect-audio")
    ia.add_argument("--split", required=True)
    t = sub.add_parser("train")
    t.add_argument("--model", required=True)
    t.add_argument("--train", required=True)
    t.add_argument("--out", required=True)
    t.add_argument("--rank", type=int, default=8)
    t.add_argument("--alpha", type=float, default=32.0)
    t.add_argument("--epochs", type=int, default=4)
    t.add_argument("--batch-size", type=int, default=4)
    t.add_argument("--learning-rate", type=float, default=3e-5)
    t.add_argument("--seed", type=int, default=0)
    e = sub.add_parser("evaluate")
    e.add_argument("--model", required=True)
    e.add_argument("--split", required=True)
    e.add_argument("--adapter")
    f = sub.add_parser("fuse")
    f.add_argument("--model", required=True)
    f.add_argument("--adapter", required=True)
    f.add_argument("--out", required=True)
    for sp in (ia, t, e, f):
        sp.add_argument("--report")
    args = p.parse_args(argv)
    global REPORT_PATH
    REPORT_PATH = getattr(args, "report", None)
    handler = {"probe": cmd_probe, "inspect-audio": cmd_inspect_audio, "train": cmd_train, "evaluate": cmd_evaluate, "fuse": cmd_fuse}
    try:
        return handler[args.cmd](args) or 0
    except Exception as exc:  # noqa: BLE001
        emit({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
