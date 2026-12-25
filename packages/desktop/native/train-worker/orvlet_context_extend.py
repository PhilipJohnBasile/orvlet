# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Context extension by RoPE scaling with a measured long-context check (specs/context-extension-row2792.md).

``extend_checkpoint`` writes a candidate folder (rewritten config.json, every other file linked, weights untouched).
``evaluate`` measures perplexity and a seeded needle-in-a-haystack at the new length; ``decide`` applies the user's
thresholds; ``extend_and_verify`` keeps the candidate only when accepted and records both numbers in the model card.

  python3 orvlet_context_extend.py --model DIR --out OUT --method yarn --factor 2 --text FILE --length 81920 \
      --min-needle-accuracy 0.8 [--max-perplexity N] [--max-perplexity-ratio R]
"""

import argparse
import json
import math
import os
import random
import re
import shutil
import sys
from pathlib import Path

TOOL_VERSION = "1"
CARD_NAME = "context_extension_card.json"
METHODS = ("linear", "ntk", "yarn")
DEFAULT_DEPTHS = (0.0, 0.25, 0.5, 0.75, 1.0)
WORD_BANK = ("amber", "birch", "cobalt", "dune", "ember", "fjord", "garnet", "harbor", "indigo", "juniper")


class ExtendRefused(Exception):
    """Raised before anything is written (or after cleanup) when the request cannot be honoured."""


# ---------------------------------------------------------------- configuration

def _text_block(config):
    return config["text_config"] if isinstance(config.get("text_config"), dict) else config


def family_supported(model_type):
    """True when the mlx_lm module for this family builds its rope through initialize_rope."""
    try:
        import importlib.util
        import mlx_lm
        spec = importlib.util.find_spec("mlx_lm.models." + str(model_type).replace("-", "_"))
        if spec is None or not spec.origin:
            return False
        return "initialize_rope" in Path(spec.origin).read_text(encoding="utf-8")
    except Exception:
        return False


def scaling_for(method, factor, original):
    if method not in METHODS:
        raise ExtendRefused("Unknown method %r; choose one of %s." % (method, ", ".join(METHODS)))
    if isinstance(factor, bool) or not isinstance(factor, (int, float)) or not math.isfinite(factor) or factor <= 1:
        raise ExtendRefused("The scaling factor must be a number greater than 1.")
    if method == "linear":
        return {"rope_type": "linear", "factor": float(factor)}
    if method == "ntk":
        return {"rope_type": "dynamic", "factor": float(factor)}
    return {"rope_type": "yarn", "factor": float(factor), "original_max_position_embeddings": int(original)}


def rewrite_config(config, method, factor, supported=family_supported):
    """Return (new_config, info). Raises ExtendRefused; never mutates ``config``."""
    config = json.loads(json.dumps(config))
    block = _text_block(config)
    model_type = block.get("model_type") or config.get("model_type")
    if not model_type or not supported(model_type):
        raise ExtendRefused("Model family %r does not route RoPE through mlx_lm's initialize_rope, so scaling cannot be applied." % (model_type,))
    original = block.get("max_position_embeddings")
    if isinstance(original, bool) or not isinstance(original, int) or original <= 0:
        raise ExtendRefused("config.json has no positive integer max_position_embeddings.")
    for key in ("rope_scaling", "rope_parameters"):
        existing = block.get(key)
        if isinstance(existing, dict):
            kind = existing.get("rope_type") or existing.get("type") or "default"
            if kind != "default":
                raise ExtendRefused("The source already uses %s scaling (%s); scalings are not stacked." % (kind, key))
    scaling = scaling_for(method, factor, original)
    extended = int(round(original * factor))
    block["rope_scaling"] = scaling
    if isinstance(block.get("rope_parameters"), dict):
        block["rope_parameters"] = {**block["rope_parameters"], **scaling}
    block["max_position_embeddings"] = original if method == "ntk" else extended
    info = {"method": method, "factor": float(factor), "originalMaxPositions": original, "extendedMaxPositions": extended,
            "ropeScaling": scaling, "modelType": model_type}
    block["orvlet_context_extension"] = {**info, "toolVersion": TOOL_VERSION, "accepted": None}
    return config, info


def extend_checkpoint(src, dst, method, factor, link="symlink", supported=family_supported):
    src, dst = Path(src), Path(dst)
    if not (src / "config.json").is_file():
        raise ExtendRefused("%s has no config.json." % src)
    if dst.exists():
        raise ExtendRefused("%s already exists; it is never overwritten." % dst)
    if link not in ("symlink", "hardlink"):
        raise ExtendRefused("link must be symlink or hardlink.")
    config, info = rewrite_config(json.loads((src / "config.json").read_text(encoding="utf-8")), method, factor, supported)
    staging = dst.with_name(dst.name + ".partial")
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True)
    try:
        for entry in sorted(src.iterdir()):
            if entry.name == "config.json" or entry.name.startswith("."):
                continue
            target = staging / entry.name
            if entry.is_dir():
                target.symlink_to(entry.resolve()) if link == "symlink" else shutil.copytree(entry, target, copy_function=os.link)
            elif link == "symlink":
                target.symlink_to(entry.resolve())
            else:
                try:
                    os.link(entry, target)
                except OSError as error:
                    raise ExtendRefused("Hard link failed for %s (%s); use symlink across volumes." % (entry.name, error))
        (staging / "config.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
        staging.rename(dst)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return info


# ---------------------------------------------------------------- needle in a haystack

def split_sentences(text):
    return [part.strip() for part in re.split(r"(?<=[.!?])\s+|\n+", text) if part.strip()]


def make_needle(seed, depth):
    rng = random.Random("%s:%s" % (seed, depth))
    vault = rng.choice(WORD_BANK) + "-" + str(rng.randint(10, 99))
    code = "".join(rng.choice("0123456789") for _ in range(6))
    return vault, code


def build_trial(encode, sentences, length, depth, seed, question_reserve=48):
    """Return (prompt_token_ids, code). Filler is sentence-aligned; the prompt never exceeds ``length`` tokens."""
    vault, code = make_needle(seed, depth)
    needle_ids = encode("The secret passkey for vault %s is %s." % (vault, code))
    question_ids = encode("\n\nQuestion: What is the secret passkey for vault %s?\nAnswer: The secret passkey for vault %s is" % (vault, vault))
    budget = length - len(needle_ids) - len(question_ids)
    if budget <= 0:
        raise ExtendRefused("Length %d is too short for the needle and question." % length)
    rng = random.Random("%s:filler" % seed)
    start = rng.randrange(len(sentences)) if sentences else 0
    filler, used, index = [], 0, 0
    while sentences and used < budget:
        ids = encode(sentences[(start + index) % len(sentences)] + " ")
        index += 1
        if used + len(ids) > budget:
            break
        filler.append(ids)
        used += len(ids)
        if index > len(sentences) * 4 + 8:
            raise ExtendRefused("The text is too short to fill %d tokens." % length)
    if used < budget * 0.9:
        raise ExtendRefused("The text supplies only %d filler tokens; %d are needed." % (used, budget))
    cut = 0
    target = int(round(depth * used))
    running = 0
    for position, ids in enumerate(filler):
        if running >= target:
            break
        running += len(ids)
        cut = position + 1
    prompt = [t for ids in filler[:cut] for t in ids] + needle_ids + [t for ids in filler[cut:] for t in ids] + question_ids
    assert len(prompt) <= length
    return prompt, code


def needle_check(encode, decode, generate, text, length, depths=DEFAULT_DEPTHS, seeds=(1, 2), max_new=12):
    sentences = split_sentences(text)
    trials = []
    for depth in depths:
        for seed in seeds:
            prompt, code = build_trial(encode, sentences, length, depth, seed)
            answer = decode(generate(prompt, max_new))
            trials.append({"depth": depth, "seed": seed, "promptTokens": len(prompt), "code": code, "answer": answer, "passed": code in answer})
    per_depth = {}
    for depth in depths:
        rows = [t for t in trials if t["depth"] == depth]
        per_depth[str(depth)] = sum(t["passed"] for t in rows) / len(rows)
    return {"accuracy": sum(t["passed"] for t in trials) / len(trials), "perDepth": per_depth, "trials": trials,
            "depths": list(depths), "seeds": list(seeds)}


# ---------------------------------------------------------------- perplexity

def window_nll(model, ids, chunk=4096, tail_from=None):
    """Mean next-token NLL of one window; also the mean over targets at index >= tail_from."""
    import mlx.core as mx
    inputs = mx.array(ids)[None]
    inner = getattr(model, "model", None)
    hidden = inner(inputs) if inner is not None else None
    total, count, tail_total, tail_count = 0.0, 0, 0.0, 0
    n = len(ids) - 1
    for start in range(0, n, chunk):
        end = min(start + chunk, n)
        if hidden is not None:
            part = hidden[:, start:end]
            logits = model.lm_head(part) if hasattr(model, "lm_head") else inner.embed_tokens.as_linear(part)
        else:
            logits = model(inputs)[:, start:end]
        logits = logits.astype(mx.float32)
        targets = mx.array(ids[start + 1:end + 1])[None]
        nll = mx.logsumexp(logits, axis=-1) - mx.take_along_axis(logits, targets[..., None], axis=-1)[..., 0]
        mx.eval(nll)
        values = nll[0].tolist()
        total += sum(values)
        count += len(values)
        if tail_from is not None:
            for offset, value in enumerate(values):
                if start + offset + 1 >= tail_from:
                    tail_total += value
                    tail_count += 1
        del logits, nll
    return {"nll": total / count, "tokens": count, "tailNll": (tail_total / tail_count) if tail_count else None, "tailTokens": tail_count}


def perplexity_check(model, encode, text, length, original, chunk=4096):
    ids = encode(text)
    if len(ids) < length:
        raise ExtendRefused("The text has %d tokens; %d are needed for the perplexity window." % (len(ids), length))
    out = window_nll(model, ids[:length], chunk=chunk, tail_from=original if original < length else None)
    return {"perplexity": math.exp(out["nll"]), "tailPerplexity": math.exp(out["tailNll"]) if out["tailNll"] is not None else None,
            "tokens": out["tokens"], "tailTokens": out["tailTokens"], "length": length}


def default_loader(path):
    from mlx_lm import load
    return load(str(path))


def evaluate(model_dir, text, length, original, depths=DEFAULT_DEPTHS, seeds=(1, 2), loader=default_loader, chunk=4096):
    import mlx.core as mx
    model, tokenizer = loader(model_dir)
    try:
        def encode(s):
            return list(tokenizer.encode(s))

        def generate(prompt, max_new):
            from mlx_lm.generate import generate_step
            eos = set(getattr(tokenizer, "eos_token_ids", None) or [])
            out = []
            for token, _ in generate_step(mx.array(prompt), model, max_tokens=max_new):
                token = int(token)
                if token in eos:
                    break
                out.append(token)
            mx.clear_cache()
            return out

        layer0 = getattr(getattr(getattr(model, "model", None), "layers", [None])[0], "self_attn", None)
        rope = type(getattr(layer0, "rope", None)).__name__ if layer0 is not None else None
        ppl = perplexity_check(model, encode, text, length, original, chunk=chunk)
        mx.clear_cache()
        needle = needle_check(encode, tokenizer.decode, generate, text, length, depths, seeds)
    finally:
        model = None
        try:
            mx.clear_cache()
        except Exception:
            pass
    return {"ropeClass": rope, "perplexity": ppl, "needle": needle}


# ---------------------------------------------------------------- decision and card

def validate_thresholds(thresholds):
    t = thresholds or {}
    acc = t.get("minNeedleAccuracy")
    if isinstance(acc, bool) or not isinstance(acc, (int, float)) or not 0 < acc <= 1:
        raise ExtendRefused("minNeedleAccuracy is required and must be in (0, 1].")
    has = False
    for key in ("maxPerplexity", "maxPerplexityRatio"):
        if t.get(key) is not None:
            value = t[key]
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
                raise ExtendRefused("%s must be a positive number." % key)
            has = True
    if not has:
        raise ExtendRefused("Give maxPerplexity or maxPerplexityRatio (or both); there is no default threshold.")
    return {k: t[k] for k in ("minNeedleAccuracy", "maxPerplexity", "maxPerplexityRatio") if t.get(k) is not None}


def decide(extended, baseline, thresholds):
    """Accept only when every supplied threshold holds. Returns (accepted, reasons, ratio)."""
    t = validate_thresholds(thresholds)
    reasons = []
    ppl, base = extended["perplexity"]["perplexity"], baseline["perplexity"]["perplexity"]
    ratio = ppl / base if base else None
    acc = extended["needle"]["accuracy"]
    if not math.isfinite(ppl):
        reasons.append("extended perplexity is not finite")
    if acc < t["minNeedleAccuracy"]:
        reasons.append("needle accuracy %.3f is below %.3f" % (acc, t["minNeedleAccuracy"]))
    if "maxPerplexity" in t and not ppl <= t["maxPerplexity"]:
        reasons.append("perplexity %.4f exceeds %.4f" % (ppl, t["maxPerplexity"]))
    if "maxPerplexityRatio" in t and not (ratio is not None and ratio <= t["maxPerplexityRatio"]):
        reasons.append("perplexity ratio %s exceeds %.4f" % ("n/a" if ratio is None else "%.4f" % ratio, t["maxPerplexityRatio"]))
    return not reasons, reasons, ratio


def build_card(info, extended, baseline, thresholds, accepted, reasons, ratio, length, text_tokens=None):
    try:
        import mlx_lm
        version = getattr(mlx_lm, "__version__", None)
    except Exception:
        version = None
    return {"format": "orvlet.context-extension-card", "toolVersion": TOOL_VERSION, "accepted": accepted, "reasons": reasons,
            "method": info["method"], "factor": info["factor"], "ropeScaling": info["ropeScaling"],
            "originalMaxPositions": info["originalMaxPositions"], "extendedMaxPositions": info["extendedMaxPositions"],
            "checkedLength": length, "thresholds": thresholds, "mlxLmVersion": version, "ropeClass": extended.get("ropeClass"),
            "perplexity": {"extended": extended["perplexity"], "baseline": baseline["perplexity"], "ratio": ratio},
            "needle": {"extended": {k: extended["needle"][k] for k in ("accuracy", "perDepth", "depths", "seeds")},
                       "baseline": {k: baseline["needle"][k] for k in ("accuracy", "perDepth", "depths", "seeds")}},
            "trials": {"extended": extended["needle"]["trials"], "baseline": baseline["needle"]["trials"]}}


def extend_and_verify(src, dst, method, factor, text, length, thresholds, depths=DEFAULT_DEPTHS, seeds=(1, 2), link="symlink",
                      loader=default_loader, chunk=4096, supported=family_supported, baseline=None):
    thresholds = validate_thresholds(thresholds)
    dst = Path(dst)
    info = extend_checkpoint(src, dst, method, factor, link=link, supported=supported)
    if length <= info["originalMaxPositions"]:
        shutil.rmtree(dst)
        raise ExtendRefused("The check length %d is not beyond the original window %d, so it cannot show an extension." % (length, info["originalMaxPositions"]))
    if length > info["extendedMaxPositions"]:
        shutil.rmtree(dst)
        raise ExtendRefused("The check length %d exceeds the extended window %d." % (length, info["extendedMaxPositions"]))
    try:
        extended = evaluate(dst, text, length, info["originalMaxPositions"], depths, seeds, loader, chunk)
        base = baseline or evaluate(src, text, length, info["originalMaxPositions"], depths, seeds, loader, chunk)
    except BaseException:
        shutil.rmtree(dst, ignore_errors=True)
        raise
    accepted, reasons, ratio = decide(extended, base, thresholds)
    card = build_card(info, extended, base, thresholds, accepted, reasons, ratio, length)
    if accepted:
        (dst / CARD_NAME).write_text(json.dumps(card, indent=2), encoding="utf-8")
        config = json.loads((dst / "config.json").read_text(encoding="utf-8"))
        block = _text_block(config)
        summary = {"accepted": True, "checkedLength": length, "perplexity": extended["perplexity"]["perplexity"],
                   "baselinePerplexity": base["perplexity"]["perplexity"], "needleAccuracy": extended["needle"]["accuracy"],
                   "baselineNeedleAccuracy": base["needle"]["accuracy"], "card": CARD_NAME}
        block["orvlet_context_extension"] = {**block["orvlet_context_extension"], **summary}
        (dst / "config.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
        card_path = dst / CARD_NAME
    else:
        shutil.rmtree(dst)
        card_path = dst.with_name(dst.name + ".context-extension-card.json")
        card_path.write_text(json.dumps(card, indent=2), encoding="utf-8")
    return {"accepted": accepted, "reasons": reasons, "cardPath": str(card_path), "card": card}


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--model", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--method", required=True, choices=METHODS)
    p.add_argument("--factor", required=True, type=float)
    p.add_argument("--text", required=True)
    p.add_argument("--length", required=True, type=int)
    p.add_argument("--min-needle-accuracy", type=float, required=True)
    p.add_argument("--max-perplexity", type=float)
    p.add_argument("--max-perplexity-ratio", type=float)
    p.add_argument("--seeds", type=int, nargs="+", default=[1, 2])
    p.add_argument("--link", choices=("symlink", "hardlink"), default="symlink")
    a = p.parse_args(argv)
    try:
        result = extend_and_verify(a.model, a.out, a.method, a.factor, Path(a.text).read_text(encoding="utf-8"), a.length,
                                   {"minNeedleAccuracy": a.min_needle_accuracy, "maxPerplexity": a.max_perplexity,
                                    "maxPerplexityRatio": a.max_perplexity_ratio}, seeds=tuple(a.seeds), link=a.link)
    except ExtendRefused as error:
        print(json.dumps({"event": "refused", "message": str(error)}))
        return 2
    print(json.dumps({"event": "result", "accepted": result["accepted"], "reasons": result["reasons"], "cardPath": result["cardPath"]}))
    return 0 if result["accepted"] else 3


if __name__ == "__main__":
    sys.exit(main())
