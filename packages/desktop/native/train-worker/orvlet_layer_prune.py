# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Layer removal ranked by loss on the user's own data (specs/layer-prune-row2793.md).

  python3 orvlet_layer_prune.py --model DIR --data FILE --target-layers N [--mode rank|contiguous|greedy]
                                [--heal-iters N] [--rank-only] --out OUT
"""

import argparse
import contextlib
import json
import sys
from pathlib import Path

REPORT_FORMAT = "orvlet.layer-prune-report"
MODES = ("rank", "contiguous", "greedy")


def _build_parser():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--model", required=True)
    p.add_argument("--data", required=True)
    p.add_argument("--target-layers", type=int, required=True)
    p.add_argument("--mode", choices=MODES, default="contiguous")
    p.add_argument("--keep-first", type=int, default=0)
    p.add_argument("--keep-last", type=int, default=0)
    p.add_argument("--max-length", type=int, default=256)
    p.add_argument("--heldout-fraction", type=float, default=0.25)
    p.add_argument("--heal-iters", type=int, default=0)
    p.add_argument("--heal-rank", type=int, default=8)
    p.add_argument("--heal-layers", type=int, default=8)
    p.add_argument("--heal-lr", type=float, default=2e-4)
    p.add_argument("--rank-only", action="store_true")
    p.add_argument("--out")
    return p


if __name__ == "__main__" and any(flag in sys.argv[1:] for flag in ("-h", "--help")):
    _build_parser().parse_args()

from orvlet_merge import MergeRefused  # noqa: E402


class PruneRefused(MergeRefused):
    """The request cannot be carried out; nothing was written."""


# ---------------------------------------------------------------- data

def _sample_text(row):
    if isinstance(row, str):
        return row
    if not isinstance(row, dict):
        return None
    if isinstance(row.get("text"), str):
        return row["text"]
    if isinstance(row.get("prompt"), str) and isinstance(row.get("completion"), str):
        return row["prompt"] + row["completion"]
    if isinstance(row.get("messages"), list):
        return "\n".join("%s: %s" % (m.get("role", "user"), m.get("content", "")) for m in row["messages"] if isinstance(m, dict))
    return None


def read_samples(path):
    file = Path(path)
    if not file.is_file():
        raise PruneRefused("Data file %s does not exist." % file)
    texts = []
    for line in file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        if file.suffix == ".jsonl":
            try:
                text = _sample_text(json.loads(line))
            except json.JSONDecodeError:
                raise PruneRefused("%s holds a line that is not valid JSON." % file)
        else:
            text = line
        if text and text.strip():
            texts.append(text)
    if not texts:
        raise PruneRefused("%s holds no usable samples." % file)
    return texts


def tokenize(tokenizer, texts, max_length):
    out = [list(tokenizer.encode(t))[:max_length] for t in texts]
    out = [ids for ids in out if len(ids) >= 2]
    if not out:
        raise PruneRefused("No sample has at least two tokens.")
    return out


def split(sequences, heldout_fraction):
    """Deterministic split: every k-th sample is held out (the last one when fewer than k exist)."""
    if len(sequences) < 2:
        return list(sequences), list(sequences)
    step = max(2, round(1 / heldout_fraction)) if heldout_fraction > 0 else len(sequences) + 1
    held_index = {i for i in range(len(sequences)) if i % step == step - 1} or {len(sequences) - 1}
    return ([s for i, s in enumerate(sequences) if i not in held_index],
            [s for i, s in enumerate(sequences) if i in held_index])


# ---------------------------------------------------------------- model

def inner(model):
    """The module that owns the ``layers`` list."""
    for candidate in (getattr(model, "model", None), model, getattr(getattr(model, "language_model", None), "model", None)):
        if candidate is not None and isinstance(getattr(candidate, "layers", None), list):
            return candidate
    raise PruneRefused("This architecture exposes no layers list to ablate.")


class _Skip:
    """Identity layer: the hidden state passes through; the KV cache is untouched."""

    def __init__(self, original):
        self.use_sliding = getattr(original, "use_sliding", False)
        self.is_linear = getattr(original, "is_linear", False)

    def __call__(self, h, *args, **kwargs):
        return h


@contextlib.contextmanager
def skipping(model, indices):
    layers = inner(model).layers
    saved = {i: layers[i] for i in indices}
    for i in indices:
        layers[i] = _Skip(saved[i])
    try:
        yield
    finally:
        for i, layer in saved.items():
            layers[i] = layer


def dataset_loss(model, sequences):
    """Token-weighted mean next-token cross entropy over ``sequences`` (lists of token ids)."""
    import mlx.core as mx
    import mlx.nn as nn
    total, count = 0.0, 0
    for ids in sequences:
        x = mx.array([ids])
        loss = nn.losses.cross_entropy(model(x[:, :-1]).astype(mx.float32), x[:, 1:], reduction="sum")
        mx.eval(loss)
        total += loss.item()
        count += len(ids) - 1
    return total / count


def ablate(model, sequences, candidates=None, removed=()):
    """Loss with each candidate layer additionally skipped (on top of ``removed``). Returns (baseline, {layer: loss})."""
    count = len(inner(model).layers)
    base = dataset_loss(model, sequences) if not removed else None
    if removed:
        with skipping(model, list(removed)):
            base = dataset_loss(model, sequences)
    out = {}
    for i in (range(count) if candidates is None else candidates):
        if i in removed:
            continue
        with skipping(model, list(removed) + [i]):
            out[i] = dataset_loss(model, sequences)
    return base, out


# ---------------------------------------------------------------- selection

def eligible(count, keep_first, keep_last):
    return [i for i in range(count) if keep_first <= i < count - keep_last]


def rank(deltas):
    return sorted(deltas, key=lambda i: (deltas[i], i))


def select_cut(deltas, count, remove, mode, keep_first=0, keep_last=0, greedy_step=None):
    """Choose ``remove`` layers to drop. ``greedy_step(removed)`` returns {layer: loss delta} given removed layers."""
    if mode not in MODES:
        raise PruneRefused("Unknown mode %r; expected one of %s." % (mode, ", ".join(MODES)))
    allowed = eligible(count, keep_first, keep_last)
    if not 1 <= remove <= len(allowed):
        raise PruneRefused("Cannot remove %d layers: only %d are removable after keep-first/keep-last." % (remove, len(allowed)))
    if mode == "rank":
        return sorted(rank({i: deltas[i] for i in allowed})[:remove])
    if mode == "contiguous":
        best = None
        for start in range(len(allowed) - remove + 1):
            window = allowed[start:start + remove]
            if window[-1] - window[0] != remove - 1:
                continue
            cost = sum(deltas[i] for i in window)
            if best is None or cost < best[0]:
                best = (cost, window)
        if best is None:
            raise PruneRefused("No contiguous run of %d removable layers exists." % remove)
        return best[1]
    removed = []
    while len(removed) < remove:
        step = greedy_step(removed, [i for i in allowed if i not in removed])
        removed.append(min(step, key=lambda i: (step[i], i)))
    return sorted(removed)


def kept_ranges(count, removed):
    gone, ranges, start = set(removed), [], None
    for i in range(count + 1):
        if i < count and i not in gone:
            start = i if start is None else start
        elif start is not None:
            ranges.append([start, i])
            start = None
    return ranges


# ---------------------------------------------------------------- healing

def heal(model, train, heldout, iters, rank_=8, layers=8, lr=2e-4, scale=20.0, batch=2, adapter_dir=None):
    """Short in-process LoRA on ``train``; returns the report dict (model is left with the adapter applied)."""
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten
    from mlx_lm.tuner.utils import linear_to_lora_layers

    model.freeze()
    config = {"rank": rank_, "scale": scale, "dropout": 0.0}
    count = len(inner(model).layers)
    layers = min(layers, count)
    linear_to_lora_layers(model, layers, config)

    def loss_fn(m, tokens, mask):
        ce = nn.losses.cross_entropy(m(tokens[:, :-1]).astype(mx.float32), tokens[:, 1:]) * mask
        return ce.sum() / mask.sum()

    optimizer = optim.Adam(learning_rate=lr)
    grad = nn.value_and_grad(model, loss_fn)
    curve = []
    for step in range(iters):
        rows = [train[(batch * step + k) % len(train)] for k in range(batch)]
        width = max(len(r) for r in rows)
        tokens = mx.array([r + [0] * (width - len(r)) for r in rows])
        mask = mx.array([[1.0] * (len(r) - 1) + [0.0] * (width - len(r)) for r in rows])
        value, grads = grad(model, tokens, mask)
        optimizer.update(model, grads)
        mx.eval(model.parameters(), optimizer.state, value)
        curve.append(round(value.item(), 4))
    if adapter_dir is not None:
        adapter_dir = Path(adapter_dir)
        adapter_dir.mkdir(parents=True)
        mx.save_safetensors(str(adapter_dir / "adapters.safetensors"), dict(tree_flatten(model.trainable_parameters())))
        (adapter_dir / "adapter_config.json").write_text(json.dumps({"fine_tune_type": "lora", "num_layers": layers, "lora_parameters": config}))
    return {"iters": iters, "rank": rank_, "layers": layers, "learningRate": lr, "trainLossCurve": curve,
            "heldOutLoss": dataset_loss(model, heldout), "rankingSetLoss": dataset_loss(model, train)}


def fraction_restored(baseline, cut, healed):
    lost = cut - baseline
    return None if lost <= 1e-9 else (cut - healed) / lost


# ---------------------------------------------------------------- orchestration

def prune(model_dir, data, target_layers, out_dir=None, mode="contiguous", keep_first=0, keep_last=0, max_length=256,
          heldout_fraction=0.25, heal_iters=0, heal_rank=8, heal_layers=8, heal_lr=2e-4, rank_only=False):
    from mlx_lm.utils import load
    import orvlet_layer_stack as ls

    if out_dir is not None and Path(out_dir).exists():
        raise PruneRefused("%s already exists; pruning never overwrites." % out_dir)
    model, tokenizer = load(str(model_dir))
    return prune_loaded(model, tokenizer, model_dir, data, target_layers, out_dir, mode, keep_first, keep_last, max_length,
                        heldout_fraction, heal_iters, heal_rank, heal_layers, heal_lr, rank_only, ls)


def prune_loaded(model, tokenizer, model_dir, data, target_layers, out_dir, mode, keep_first, keep_last, max_length,
                 heldout_fraction, heal_iters, heal_rank, heal_layers, heal_lr, rank_only, ls, sequences=None):
    count = len(inner(model).layers)
    if not 1 <= target_layers < count:
        raise PruneRefused("Target layer count %d must be between 1 and %d." % (target_layers, count - 1))
    if sequences is None:
        sequences = tokenize(tokenizer, read_samples(data), max_length)
    train, heldout = split(sequences, heldout_fraction)
    baseline, single = ablate(model, train)
    deltas = {i: single[i] - baseline for i in single}
    remove = count - target_layers

    def greedy_step(removed, candidates):
        base, now = ablate(model, train, candidates, removed)
        return {i: now[i] - base for i in now}

    removed = select_cut(deltas, count, remove, mode, keep_first, keep_last, greedy_step)
    predicted = sum(deltas[i] for i in removed)
    base_held = dataset_loss(model, heldout)
    with skipping(model, removed):
        cut_train, cut_held = dataset_loss(model, train), dataset_loss(model, heldout)
    report = {
        "format": REPORT_FORMAT, "model": str(model_dir), "mode": mode, "layersBefore": count, "layersAfter": target_layers,
        "samples": {"ranking": len(train), "heldOut": len(heldout), "rankingTokens": sum(len(s) - 1 for s in train),
                    "heldOutTokens": sum(len(s) - 1 for s in heldout)},
        "baseline": {"rankingLoss": baseline, "heldOutLoss": base_held},
        "ranking": [{"layer": i, "lossDelta": deltas[i]} for i in rank(deltas)],
        "removedLayers": removed, "keptRanges": kept_ranges(count, removed),
        "predicted": {"lossChange": predicted, "lossAfter": baseline + predicted},
        "measured": {"rankingLossChange": cut_train - baseline, "heldOutLossChange": cut_held - base_held,
                     "rankingLossAfter": cut_train, "heldOutLossAfter": cut_held},
        "predictionError": (cut_train - baseline) - predicted,
    }
    if rank_only:
        return report
    if out_dir is None:
        raise PruneRefused("An output folder is required unless rank-only.")
    ls.build(str(model_dir), report["keptRanges"], str(out_dir))
    from mlx_lm.utils import load_model
    pruned, _config = load_model(Path(out_dir))
    if len(inner(pruned).layers) != target_layers:
        raise PruneRefused("Built checkpoint has %d layers, expected %d." % (len(inner(pruned).layers), target_layers))
    report["builtCheckpoint"] = {"layers": target_layers, "rankingLoss": dataset_loss(pruned, train), "heldOutLoss": dataset_loss(pruned, heldout)}
    if heal_iters > 0:
        healed = heal(pruned, train, heldout, heal_iters, heal_rank, heal_layers, heal_lr, adapter_dir=Path(out_dir) / "healing_adapter")
        healed["fractionRestored"] = fraction_restored(base_held, report["builtCheckpoint"]["heldOutLoss"], healed["heldOutLoss"])
        healed["fractionRestoredRankingSet"] = fraction_restored(baseline, report["builtCheckpoint"]["rankingLoss"], healed["rankingSetLoss"])
        report["healing"] = healed
    (Path(out_dir) / "layer_prune_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main(argv=None):
    p = _build_parser()
    a = p.parse_args(argv)
    if not a.rank_only and not a.out:
        p.error("--out is required unless --rank-only")
    try:
        r = prune(a.model, a.data, a.target_layers, a.out, a.mode, a.keep_first, a.keep_last, a.max_length, a.heldout_fraction,
                  a.heal_iters, a.heal_rank, a.heal_layers, a.heal_lr, a.rank_only)
    except MergeRefused as error:
        print("REFUSED: %s" % error, file=sys.stderr)
        return 2
    print("Remove %s: predicted %+.4f, measured %+.4f (ranking), %+.4f (held out)" % (
        r["removedLayers"], r["predicted"]["lossChange"], r["measured"]["rankingLossChange"], r["measured"]["heldOutLossChange"]))
    if "healing" in r:
        print("Healing restored %s of the held-out loss" % r["healing"]["fractionRestored"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
