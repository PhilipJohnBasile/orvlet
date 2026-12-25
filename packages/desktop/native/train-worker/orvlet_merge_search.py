# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Seeded on-device evolutionary merge search scored by a held-out JSONL (specs/merge-search-row2788.md).

A (1+lambda) strategy with diagonal step-size adaptation searches per-model linear weights (and optionally the
method: linear, slerp, ties) of two to four local checkpoints. Every candidate is a streaming merge written to a
scratch folder, scored by mean token loss over the held-out file, and deleted unless it is the best so far.
Budgets (candidates, wall seconds, memory) stop the search with the best merge found; the winner is moved to the
output folder with ``recipe.json`` so ``replay`` rebuilds it bit for bit.

  python3 orvlet_merge_search.py search --model A --model B --data held.jsonl --out OUT [--method linear ...]
  python3 orvlet_merge_search.py replay --recipe OUT/recipe.json --out NEW
"""

import argparse
import hashlib
import json
import math
import resource
import shutil
import struct
import sys
import time
from pathlib import Path

SEARCH_METHODS = ("linear", "slerp", "ties")


def _build_parser():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    s = sub.add_parser("search")
    s.add_argument("--model", action="append", required=True)
    s.add_argument("--data", required=True)
    s.add_argument("--out", required=True)
    s.add_argument("--method", action="append", choices=SEARCH_METHODS)
    s.add_argument("--seed", type=int, default=0)
    s.add_argument("--max-candidates", type=int, default=24)
    s.add_argument("--max-seconds", type=float, default=600.0)
    s.add_argument("--max-memory-mb", type=float)
    r = sub.add_parser("replay")
    r.add_argument("--recipe", required=True)
    r.add_argument("--out", required=True)
    return parser


if __name__ == "__main__" and any(flag in sys.argv[1:] for flag in ("-h", "--help")):
    _build_parser().parse_args()

import numpy as np  # noqa: E402

import orvlet_merge as om  # noqa: E402
from orvlet_merge import MergeRefused  # noqa: E402

RECIPE_FORMAT = "orvlet.merge-search-recipe"
MIN_SIGMA, MAX_SIGMA, MUTATE_METHOD_PROBABILITY = 0.02, 0.5, 0.15


class SearchRefused(MergeRefused):
    """The search request cannot be carried out; nothing was written."""


# ---------------------------------------------------------------- candidates

def dimension(method, model_count):
    return model_count if method == "linear" else 1


def neutral(method, model_count):
    """The unbiased starting point: equal weights, t = 0.5, TIES density 0.2."""
    if method == "linear":
        return [0.5] * model_count
    return [0.5] if method == "slerp" else [round((0.2 - 0.05) / 0.95, 4)]


def decode(method, x, model_dirs):
    """The exact ``orvlet_merge.merge`` arguments a genome stands for (everything rounded to 4 decimals)."""
    models = [str(m) for m in model_dirs]
    x = [round(min(1.0, max(0.0, float(v))), 4) for v in x]
    if method == "linear":
        weights = x if sum(x) > 0 else [1.0] * len(models)
        return {"method": "linear", "models": models, "base": None, "weights": weights, "params": {}}
    if method == "slerp":
        return {"method": "slerp", "models": models, "base": None, "weights": None, "params": {"t": x[0]}}
    return {"method": "ties", "models": models[1:], "base": models[0], "weights": None,
            "params": {"density": round(0.05 + 0.95 * x[0], 4)}}


def check_request(model_count, methods):
    if not 2 <= model_count <= 4:
        raise SearchRefused("A merge search takes two to four checkpoints; this request has %d." % model_count)
    if not methods or any(m not in SEARCH_METHODS for m in methods):
        raise SearchRefused("Search methods must be a non-empty subset of %s." % ", ".join(SEARCH_METHODS))
    if "slerp" in methods and model_count != 2:
        raise SearchRefused("SLERP interpolates exactly two checkpoints; this request has %d." % model_count)
    if "ties" in methods and model_count < 3:
        raise SearchRefused("TIES uses the first checkpoint as the base and needs at least two more; this request has %d." % model_count)


# ---------------------------------------------------------------- search core (no I/O)

def run_search(evaluate, methods, model_count, *, seed, max_candidates, max_seconds, lam=4, clock=time.monotonic,
               memory_ok=lambda: True, on_candidate=None):
    """(1+lambda) search. ``evaluate(method, x, index)`` returns a loss (lower is better). Candidate 0 is always the
    plain equal-weight linear merge. Returns ``{"best", "history", "stopReason"}``; never exceeds a budget."""
    rng = np.random.default_rng(seed)
    methods = list(dict.fromkeys(methods))
    sigma = {m: np.full(dimension(m, model_count), 0.25) for m in methods}
    history, seen, best, stop = [], set(), None, None
    started, longest = clock(), 0.0
    queue = [("linear", neutral("linear", model_count))] + [(m, neutral(m, model_count)) for m in methods if m != "linear"]

    def propose():
        if queue:
            return queue.pop(0)
        method, x = best["method"], np.array(best["x"], dtype=float)
        if len(methods) > 1 and rng.random() < MUTATE_METHOD_PROBABILITY:
            method = methods[int(rng.integers(len(methods)))]
            return method, [round(float(v), 4) for v in rng.random(dimension(method, model_count))]
        child = np.clip(x + sigma[method] * rng.standard_normal(x.size), 0.0, 1.0)
        return method, [round(float(v), 4) for v in child]

    attempts, generation_improved, generation_size = 0, False, 0
    while stop is None:
        if len(history) >= max_candidates:
            stop = "max-candidates"
        elif history and clock() - started + longest > max_seconds:
            stop = "max-seconds"
        elif not memory_ok():
            stop = "max-memory"
        if stop:
            break
        method, x = propose()
        key = json.dumps([method, x])
        attempts += 1
        if key in seen:
            if attempts > 20 * max_candidates + 50:
                stop = "converged"
            continue
        seen.add(key)
        tick = clock()
        score = float(evaluate(method, x, len(history)))
        score = score if math.isfinite(score) else math.inf
        longest = max(longest, clock() - tick)
        improved = best is None or score < best["score"]
        if improved and best is not None and best["method"] == method:
            step = np.abs(np.array(x) - np.array(best["x"]))
            sigma[method] = np.clip(0.8 * sigma[method] + 0.2 * np.maximum(step, MIN_SIGMA) * 1.5, MIN_SIGMA, MAX_SIGMA)
        entry = {"index": len(history), "method": method, "x": x, "score": score, "improved": improved}
        history.append(entry)
        if improved:
            best = entry
        if len(history) > len(methods):
            generation_size += 1
            generation_improved = generation_improved or improved
            if generation_size >= lam:  # 1/5-style rule on the generation outcome
                factor = 1.2 if generation_improved else 0.85
                sigma = {m: np.clip(s * factor, MIN_SIGMA, MAX_SIGMA) for m, s in sigma.items()}
                generation_size, generation_improved = 0, False
        if on_candidate:
            on_candidate(entry, best)
    return {"best": best, "history": history, "stopReason": stop}


# ---------------------------------------------------------------- fingerprints and scoring

def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def fingerprint(folder):
    """``indexSha256``: hash of every safetensors header (names, dtypes, shapes, offsets); ``weightsSha256``: of the files."""
    index, files = hashlib.sha256(), hashlib.sha256()
    for file in sorted(Path(folder).glob("*.safetensors")):
        with open(file, "rb") as handle:
            (size,) = struct.unpack("<Q", handle.read(8))
            header = handle.read(size)
        index.update(file.name.encode("utf-8") + b"\0" + header)
        files.update(file.name.encode("utf-8") + b"\0" + _sha256_file(file).encode("ascii"))
    return {"path": str(folder), "indexSha256": index.hexdigest(), "weightsSha256": files.hexdigest()}


def _finite(value):
    return value if math.isfinite(value) else None


def peak_memory_bytes():
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss  # bytes on macOS


class MlxScorer:
    """Mean next-token loss of a checkpoint folder over tokenized held-out sequences."""

    def __init__(self, tokenizer_dir, data, max_length):
        import orvlet_layer_prune as lp
        from mlx_lm.utils import load_tokenizer
        self.lp = lp
        self.sequences = lp.tokenize(load_tokenizer(Path(tokenizer_dir)), lp.read_samples(data), max_length)
        self.tokens = sum(len(s) - 1 for s in self.sequences)

    def __call__(self, folder):
        import mlx.core as mx
        from mlx_lm.utils import load_model
        model, _config = load_model(Path(folder))
        try:
            return self.lp.dataset_loss(model, self.sequences)
        finally:
            del model
            mx.clear_cache()


# ---------------------------------------------------------------- orchestration

def search(model_dirs, data, out_dir, methods=("linear",), seed=0, max_candidates=24, max_seconds=600.0,
           max_memory_bytes=None, lam=4, max_length=256, progress=None, scorer=None, memory_probe=peak_memory_bytes):
    """Run the search and write the best merge plus ``recipe.json`` to ``out_dir`` (must not exist)."""
    out = Path(out_dir)
    check_request(len(model_dirs), methods)
    if out.exists():
        raise SearchRefused("%s already exists; the search never overwrites." % out)
    if max_candidates < 1 or max_seconds <= 0:
        raise SearchRefused("Budgets must allow at least one candidate and some time.")
    data_path = Path(data)
    if not data_path.is_file():
        raise SearchRefused("Held-out file %s does not exist." % data_path)
    scorer = scorer or MlxScorer(model_dirs[0], data_path, max_length)
    checkpoints = [om.Checkpoint(d) for d in model_dirs]
    om.validate(checkpoints, None, "linear", None, {})
    weight_bytes = sum(f.stat().st_size for f in Path(model_dirs[0]).glob("*.safetensors"))
    if max_memory_bytes is not None and memory_probe() + 2 * weight_bytes > max_memory_bytes:
        raise SearchRefused("The memory budget is too small: one candidate needs about %.0f MiB beyond the %.0f MiB already in use."
                            % (2 * weight_bytes / 2**20, memory_probe() / 2**20))
    scratch = out.with_name(out.name + ".search-scratch")
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    models = [fingerprint(d) for d in model_dirs]
    kept = {"folder": None, "index": None}
    specs = {}
    started = time.monotonic()

    def evaluate(method, x, index):
        spec = specs[index] = decode(method, x, model_dirs)
        folder = scratch / ("cand-%d" % index)
        tick = time.monotonic()
        om.merge(spec["models"], folder, spec["method"], spec["base"], spec["weights"], spec["params"])
        try:
            score = float(scorer(folder))
        except BaseException:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        specs[index]["seconds"] = round(time.monotonic() - tick, 3)
        if math.isfinite(score) and (kept["folder"] is None or score < kept["score"]):
            if kept["folder"] is not None:
                shutil.rmtree(kept["folder"], ignore_errors=True)
            kept.update(folder=folder, index=index, score=score)
        else:
            shutil.rmtree(folder, ignore_errors=True)
        return score

    def on_candidate(entry, best):
        if progress:
            progress({"index": entry["index"], "method": entry["method"], "weights": specs[entry["index"]]["weights"],
                      "params": specs[entry["index"]]["params"], "score": _finite(entry["score"]), "bestScore": best["score"],
                      "improved": entry["improved"]})

    def memory_ok():
        return max_memory_bytes is None or memory_probe() * 1.05 <= max_memory_bytes

    try:
        outcome = run_search(evaluate, methods, len(model_dirs), seed=seed, max_candidates=max_candidates,
                             max_seconds=max_seconds, lam=lam, memory_ok=memory_ok, on_candidate=on_candidate)
        best = outcome["best"]
        if kept["folder"] is None or best is None:
            raise SearchRefused("No candidate produced a finite held-out loss.")
        best_spec = specs[kept["index"]]
        baseline = outcome["history"][0]
        recipe = {
            "format": RECIPE_FORMAT, "version": 1, "seed": seed, "methods": list(methods), "lambda": lam,
            "models": models,
            "heldOut": {"path": str(data_path), "sha256": _sha256_file(data_path), "samples": len(scorer.sequences),
                        "tokens": scorer.tokens, "maxLength": max_length} if hasattr(scorer, "sequences") else {"path": str(data_path), "sha256": _sha256_file(data_path)},
            "budget": {"maxCandidates": max_candidates, "maxSeconds": max_seconds, "maxMemoryBytes": max_memory_bytes},
            "baseline": {"index": 0, "description": "equal-weight linear merge", "score": baseline["score"]},
            "best": {"index": kept["index"], "score": kept["score"], "merge": {k: best_spec[k] for k in ("method", "models", "base", "weights", "params")},
                     "outputSha256": _sha256_file(kept["folder"] / "model.safetensors")},
            "candidates": [{"index": e["index"], "method": e["method"], "weights": specs[e["index"]]["weights"],
                            "params": specs[e["index"]]["params"], "score": _finite(e["score"]), "seconds": specs[e["index"]].get("seconds")}
                           for e in outcome["history"]],
            "stopReason": outcome["stopReason"], "seconds": round(time.monotonic() - started, 2), "peakMemoryBytes": memory_probe(),
            "replayCommand": "python3 orvlet_merge_search.py replay --recipe %s --out <new-folder>" % (out / "recipe.json"),
        }
        (kept["folder"] / "recipe.json").write_text(json.dumps(recipe, indent=2), encoding="utf-8")
        kept["folder"].rename(out)
        return recipe
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def replay(recipe_path, out_dir):
    """Rebuild the recipe's best merge into ``out_dir`` and compare the safetensors hash. Returns a result dict."""
    recipe = json.loads(Path(recipe_path).read_text(encoding="utf-8"))
    if recipe.get("format") != RECIPE_FORMAT:
        raise SearchRefused("%s is not a merge-search recipe." % recipe_path)
    for expected in recipe["models"]:
        actual = fingerprint(expected["path"]) if Path(expected["path"]).is_dir() else None
        if actual is None or actual["weightsSha256"] != expected["weightsSha256"]:
            raise SearchRefused("%s changed since the search ran (weights hash differs); the merge cannot be replayed exactly." % expected["path"])
    spec = recipe["best"]["merge"]
    om.merge(spec["models"], out_dir, spec["method"], spec["base"], spec["weights"], spec["params"])
    actual = _sha256_file(Path(out_dir) / "model.safetensors")
    return {"match": actual == recipe["best"]["outputSha256"], "expectedSha256": recipe["best"]["outputSha256"], "actualSha256": actual,
            "out": str(out_dir)}


def main(argv=None):
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "replay":
            result = replay(args.recipe, args.out)
            print(json.dumps(result))
            return 0 if result["match"] else 3
        recipe = search(args.model, args.data, args.out, tuple(args.method or ("linear",)), args.seed, args.max_candidates, args.max_seconds,
                        int(args.max_memory_mb * 2**20) if args.max_memory_mb else None,
                        progress=lambda e: print(json.dumps({"event": "candidate", **e}), flush=True))
    except MergeRefused as error:
        print("REFUSED: %s" % error, file=sys.stderr)
        return 2
    print("Best candidate %d scored %.4f (equal-weight baseline %.4f); %s" % (
        recipe["best"]["index"], recipe["best"]["score"], recipe["baseline"]["score"], args.out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
