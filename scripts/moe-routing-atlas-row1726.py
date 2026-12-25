#!/usr/bin/env python3
"""Expert warm-set admission from a routing atlas (parity row 1726).

`capture` records routed-expert selections from a real local MLX MoE, `atlas` counts the decode
routing of the user's prompts, and `admit` chooses a per-layer warm set and replays a held-out trace
under the Engine's scan-resistant policy with and without the pins. The plan is kept only when the
held-out modeled decode rate improves and an uninformative control atlas is rejected. See
specs/expert-warm-set-routing-atlas-row1726.md. No network, no Engine change.
"""

import argparse
import collections
import gc
import gzip
import hashlib
import json
import os
import struct
import sys
import time

TRACE_FORMAT = "orvlet.routing-trace"
ATLAS_FORMAT = "orvlet.routing-atlas"
PLAN_FORMAT = "orvlet.expert-warm-set"
VERSION = 1
DEFAULT_FIXED_MS = 50.4
DEFAULT_MISS_MS = 0.655


class Refused(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def _open(path, mode):
    if path.endswith(".gz"):
        return gzip.open(path, mode + "t", encoding="utf-8")
    return open(path, mode, encoding="utf-8")


def sha256_json(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def read_trace(path):
    meta, calls = None, []
    with _open(path, "r") as handle:
        for number, line in enumerate(handle, 1):
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except ValueError as error:
                raise Refused("trace-invalid", "Trace line %d is not JSON: %s" % (number, error))
            if row.get("type") == "meta":
                if meta is not None:
                    raise Refused("trace-invalid", "Trace has more than one meta line.")
                if row.get("format") != TRACE_FORMAT or row.get("version") != VERSION:
                    raise Refused("trace-invalid", "Not an %s version %d trace." % (TRACE_FORMAT, VERSION))
                meta = row
            elif row.get("type") == "call":
                calls.append(row)
            else:
                raise Refused("trace-invalid", "Trace line %d has unknown type %r." % (number, row.get("type")))
    if meta is None:
        raise Refused("trace-invalid", "Trace has no meta line.")
    if not calls:
        raise Refused("trace-invalid", "Trace has no routed calls.")
    for call in calls:
        if not isinstance(call.get("ids"), list) or not call["ids"]:
            raise Refused("trace-invalid", "A routed call has no expert ids.")
    return meta, calls


def model_shape(meta):
    model = meta.get("model") or {}
    layers, experts = model.get("layers"), model.get("experts")
    if not isinstance(layers, int) or not isinstance(experts, int) or layers <= 0 or experts <= 0:
        raise Refused("trace-invalid", "The trace meta needs positive model.layers and model.experts.")
    return layers, experts


def build_atlas(meta, calls, set_name="atlas"):
    layers, experts = model_shape(meta)
    counts = [[0] * experts for _ in range(layers)]
    facets = {}
    decode_tokens = 0
    kept = [call for call in calls if call.get("set") == set_name]
    for call in kept:
        layer = call.get("layer")
        if not isinstance(layer, int) or not 0 <= layer < layers:
            raise Refused("trace-invalid", "A routed call names layer %r." % (layer,))
        tokens = call.get("tokens")
        if not isinstance(tokens, int) or tokens <= 0:
            raise Refused("trace-invalid", "A routed call has invalid token count %r." % (tokens,))
        if tokens != 1:
            continue
        decode_tokens += 1
        facet = str(call.get("facet") or "default")
        bucket = facets.setdefault(facet, {"tokens": 0, "counts": [[0] * experts for _ in range(layers)]})
        bucket["tokens"] += 1
        for expert in call["ids"]:
            if not isinstance(expert, int) or not 0 <= expert < experts:
                raise Refused("trace-invalid", "A routed call names expert %r." % (expert,))
            counts[layer][expert] += 1
            bucket["counts"][layer][expert] += 1
    if decode_tokens == 0:
        raise Refused("atlas-empty", "Set %r has no decode calls; an atlas needs decode routing." % set_name)
    return {
        "format": ATLAS_FORMAT,
        "version": VERSION,
        "model": meta["model"],
        "source": {"set": set_name, "decodeTokens": decode_tokens, "calls": len(kept)},
        "layers": [
            {"layer": layer, "counts": counts[layer],
             "facets": {name: bucket["counts"][layer] for name, bucket in sorted(facets.items())}}
            for layer in range(layers)
        ],
        "facets": {name: {"tokens": bucket["tokens"]} for name, bucket in sorted(facets.items())},
    }


def plan_warm_set(atlas, capacity, max_layer_experts, warm_fraction):
    layers, experts = len(atlas["layers"]), len(atlas["layers"][0]["counts"])
    if not isinstance(capacity, int) or capacity <= 0:
        raise Refused("policy-invalid", "capacity must be a positive expert count.")
    if not isinstance(max_layer_experts, int) or max_layer_experts <= 0:
        raise Refused("policy-invalid", "max-layer-experts must be a positive expert count.")
    if not 0.0 < warm_fraction <= 1.0:
        raise Refused("policy-invalid", "warm-fraction must be in (0, 1].")
    total = layers * experts
    if capacity >= total:
        return {"applicable": False, "reason": "the model fits resident; no expert is streamed", "pins": []}
    if capacity < max_layer_experts:
        raise Refused("capacity-too-small", "capacity %d cannot hold one layer of %d experts." % (capacity, max_layer_experts))
    max_pins = capacity - max_layer_experts
    quota = min(experts, int(max_pins * warm_fraction // layers))
    pins = []
    for entry in atlas["layers"]:
        layer = entry["layer"]
        ranked = sorted(range(experts), key=lambda expert: (-entry["counts"][expert], expert))
        chosen = [expert for expert in ranked[:quota] if entry["counts"][expert] > 0]
        if chosen:
            pins.append({"layer": layer, "experts": chosen})
    pinned = sum(len(entry["experts"]) for entry in pins)
    if pinned == 0:
        return {"applicable": False, "reason": "the atlas pins no routed expert", "pins": []}
    return {"applicable": True, "pins": pins, "pinned": pinned, "unpinnedSlots": capacity - pinned,
            "quota": quota, "maxPins": max_pins}


def _pin_lookup(pins):
    return {(entry["layer"], expert) for entry in pins for expert in entry["experts"]}


def replay(calls, capacity, pins=None):
    """Replay the Engine's scan-resistant policy; pinned keys are protected and never evicted."""
    pinned = _pin_lookup(pins or [])
    unpinned_capacity = capacity - len(pinned)
    if unpinned_capacity < 0:
        raise Refused("plan-infeasible", "More pinned experts than cache slots.")
    order = collections.OrderedDict()  # key -> protected, cold end first
    totals = {"hits": 0, "misses": 0, "decodeHits": 0, "decodeMisses": 0,
              "decodeCalls": 0, "prefillTokens": 0, "layers": set()}
    for call in calls:
        decode = call["tokens"] == 1
        totals["layers"].add(call["layer"])
        if decode:
            totals["decodeCalls"] += 1
        else:
            totals["prefillTokens"] += call["tokens"]
        for expert in call["ids"]:
            key = (call["layer"], expert)
            if key in pinned:
                totals["hits"] += 1
                totals["decodeHits"] += decode
            elif key in order:
                totals["hits"] += 1
                totals["decodeHits"] += decode
                order.move_to_end(key)
                order[key] = True
        missing = [expert for expert in call["ids"]
                   if (call["layer"], expert) not in pinned and (call["layer"], expert) not in order]
        for expert in missing:
            key = (call["layer"], expert)
            totals["misses"] += 1
            totals["decodeMisses"] += decode
            if len(order) + len(pinned) >= capacity:
                victim = next((candidate for candidate, protected in order.items() if not protected), None)
                if victim is None:
                    victim = next(iter(order))
                del order[victim]
            order[key] = False
            order.move_to_end(key, last=False)
    return totals


def summarize(stats, layers, fixed_ms, miss_ms, expert_bytes):
    distinct = len(stats.get("layers") or []) or layers
    tokens = stats["decodeCalls"] / distinct if distinct else 0.0
    misses_per_token = stats["decodeMisses"] / tokens if tokens else 0.0
    milliseconds = fixed_ms + miss_ms * misses_per_token
    return {
        "decodeTokens": round(tokens, 6),
        "decodeHits": stats["decodeHits"],
        "decodeMisses": stats["decodeMisses"],
        "missesPerToken": round(misses_per_token, 6),
        "readBytes": stats["decodeMisses"] * int(expert_bytes or 0),
        "hitRate": round(stats["hits"] / (stats["hits"] + stats["misses"]), 6) if stats["hits"] + stats["misses"] else 0.0,
        "modeledDecodeMillisecondsPerToken": round(milliseconds, 6),
        "modeledDecodeTokensPerSecond": round(1000.0 / milliseconds, 6) if milliseconds else 0.0,
    }


def admit(atlas, eval_meta, eval_calls, capacity, max_layer_experts, warm_fraction,
          fixed_ms=DEFAULT_FIXED_MS, miss_ms=DEFAULT_MISS_MS, eval_set="eval"):
    layers = len(atlas["layers"])
    plan = plan_warm_set(atlas, capacity, max_layer_experts, warm_fraction)
    if not plan["applicable"]:
        return {"format": PLAN_FORMAT, "version": VERSION, "capacity": capacity,
                "decision": "not-applicable", "reason": plan["reason"],
                "atlas": sha256_json(atlas), "traceSet": eval_set, "pins": []}
    held_out = [call for call in eval_calls if call.get("set") == eval_set]
    if not held_out:
        raise Refused("trace-invalid", "The held-out set %r has no routed calls." % eval_set)
    shape_mismatch = (eval_meta.get("model", {}).get("layers"), eval_meta.get("model", {}).get("experts"))
    if shape_mismatch != (layers, len(atlas["layers"][0]["counts"])):
        raise Refused("trace-mismatch", "The held-out trace's model shape differs from the atlas.")
    expert_bytes = (atlas.get("model") or {}).get("expertBytes") or (eval_meta.get("model") or {}).get("expertBytes") or 0
    baseline = summarize(replay(held_out, capacity), layers, fixed_ms, miss_ms, expert_bytes)
    warm = summarize(replay(held_out, capacity, plan["pins"]), layers, fixed_ms, miss_ms, expert_bytes)

    control_atlas = json.loads(json.dumps(atlas))
    for entry in control_atlas["layers"]:
        entry["counts"] = [1] * len(entry["counts"])
        entry["facets"] = {name: [1] * len(entry["counts"]) for name in entry.get("facets", {})}
    control_plan = plan_warm_set(control_atlas, capacity, max_layer_experts, warm_fraction)
    control = None
    if control_plan["applicable"]:
        control = summarize(replay(held_out, capacity, control_plan["pins"]), layers, fixed_ms, miss_ms, expert_bytes)

    improves = warm["missesPerToken"] < baseline["missesPerToken"] and \
        warm["modeledDecodeTokensPerSecond"] > baseline["modeledDecodeTokensPerSecond"]
    control_rejected = control is None or control["modeledDecodeTokensPerSecond"] <= baseline["modeledDecodeTokensPerSecond"]
    if not improves:
        decision, reason = "reject", "the held-out decode rate did not improve"
    elif not control_rejected:
        decision, reason = "reject", "the uninformative control also passed the gate"
    else:
        decision, reason = "keep", "the held-out modeled decode rate improved and the control was rejected"
    return {
        "format": PLAN_FORMAT, "version": VERSION,
        "capacity": capacity, "maxLayerExperts": max_layer_experts, "warmFraction": warm_fraction,
        "atlas": sha256_json(atlas), "traceSet": eval_set,
        "pins": plan["pins"], "pinned": plan["pinned"], "unpinnedSlots": plan["unpinnedSlots"],
        "throughputModel": {"fixedMilliseconds": fixed_ms, "millisecondsPerMiss": miss_ms,
                            "source": "row-1547 v2-engine calibration; comparative, not a measurement"},
        "evidence": {"baseline": baseline, "warm": warm, "control": control},
        "decision": decision, "reason": reason,
    }


# ── capture (the only path that imports mlx) ────────────────────────────────────────────────────────

def safetensors_expert_bytes(directory, layers, experts):
    index_path = os.path.join(directory, "model.safetensors.index.json")
    files = [os.path.join(directory, "model.safetensors")]
    if os.path.exists(index_path):
        with open(index_path, encoding="utf-8") as handle:
            weight_map = json.load(handle).get("weight_map") or {}
        files = sorted({os.path.join(directory, name) for name in weight_map.values()})
    total = 0
    for path in files:
        if not os.path.exists(path):
            continue
        with open(path, "rb") as handle:
            length = struct.unpack("<Q", handle.read(8))[0]
            header = json.loads(handle.read(length))
        for name, entry in header.items():
            if name == "__metadata__":
                continue
            if ".switch_mlp." in name or ".mlp.experts." in name or ".ffn.experts." in name:
                start, end = entry["data_offsets"]
                total += end - start
    return total // (layers * experts) if layers and experts else 0


def load_prompts(path):
    rows = []
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    try:
        parsed = json.loads(text)
        rows = parsed if isinstance(parsed, list) else [parsed]
    except ValueError:
        rows = [json.loads(line) for line in text.splitlines() if line.strip()]
    prompts = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("text"), str) or not row["text"].strip():
            raise Refused("prompts-invalid", "Every prompt needs a non-empty text.")
        prompts.append({"set": str(row.get("set") or "atlas"), "facet": str(row.get("facet") or "default"),
                        "text": row["text"]})
    if not prompts:
        raise Refused("prompts-invalid", "The prompt file is empty.")
    return prompts


def capture(model_dir, prompts, out_path, max_tokens=24, max_prompt_tokens=600):
    import mlx.core as mx
    from mlx_lm import load, stream_generate
    from mlx_lm.models.switch_layers import SwitchGLU
    from mlx_lm.sample_utils import make_sampler

    with open(os.path.join(model_dir, "config.json"), encoding="utf-8") as handle:
        config = json.load(handle)
    layers = config.get("num_hidden_layers")
    experts = config.get("num_experts") or config.get("num_local_experts")
    top_k = config.get("num_experts_per_tok")
    if not all(isinstance(value, int) and value > 0 for value in (layers, experts, top_k)):
        raise Refused("model-unsupported", "The checkpoint config lacks integer num_hidden_layers, num_experts and num_experts_per_tok.")
    model, tokenizer = load(model_dir)
    blocks = model.model.layers if hasattr(model, "model") else model.layers
    layer_of = {id(block.mlp.switch_mlp): index for index, block in enumerate(blocks)
                if hasattr(block, "mlp") and hasattr(block.mlp, "switch_mlp")}
    state = {"calls": []}
    original = SwitchGLU.__call__

    def wrapped(switch, x, indices):
        layer = layer_of.get(id(switch))
        if layer is not None:
            ids = list(dict.fromkeys(int(value) for value in indices.reshape(-1).tolist()))
            state["calls"].append({"layer": layer, "tokens": int(x.shape[0]), "ids": ids})
        return original(switch, x, indices)

    meta = {
        "type": "meta", "format": TRACE_FORMAT, "version": VERSION,
        "model": {"id": os.path.basename(model_dir.rstrip("/")), "modelType": config.get("model_type"),
                  "layers": layers, "experts": experts, "topK": top_k,
                  "expertBytes": safetensors_expert_bytes(model_dir, layers, experts)},
        "sets": dict(collections.Counter(prompt["set"] for prompt in prompts)),
        "sampling": {"temperature": 0, "maxTokens": max_tokens, "maxPromptTokens": max_prompt_tokens},
    }
    calls = []
    started = time.time()
    SwitchGLU.__call__ = wrapped
    try:
        for index, prompt in enumerate(prompts):
            state["calls"] = []
            token_ids = tokenizer.encode(prompt["text"])[:max_prompt_tokens]
            if not token_ids:
                raise Refused("prompts-invalid", "Prompt %d tokenizes to nothing." % index)
            for _ in stream_generate(model, tokenizer, token_ids, max_tokens=max_tokens,
                                     sampler=make_sampler(temp=0.0)):
                pass
            for call in state["calls"]:
                calls.append({"type": "call", "set": prompt["set"], "facet": prompt["facet"],
                              "prompt": index, **call})
    finally:
        SwitchGLU.__call__ = original
        del model
        gc.collect()
        mx.clear_cache()
    with _open(out_path, "w") as handle:
        handle.write(json.dumps(meta, sort_keys=True) + "\n")
        for call in calls:
            handle.write(json.dumps(call, sort_keys=True) + "\n")
    return {"trace": out_path, "calls": len(calls), "prompts": len(prompts),
            "seconds": round(time.time() - started, 3), "sets": meta["sets"]}


# ── CLI ──────────────────────────────────────────────────────────────────────────────────────────────

def write_json(path, value):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(value, handle, indent=1, sort_keys=True)
        handle.write("\n")


def main(argv=None):
    parser = argparse.ArgumentParser(description="Routing-atlas expert warm-set admission (row 1726).")
    sub = parser.add_subparsers(dest="command", required=True)
    capture_parser = sub.add_parser("capture", help="record routed experts from a local MLX MoE")
    capture_parser.add_argument("--model", required=True)
    capture_parser.add_argument("--prompts", required=True)
    capture_parser.add_argument("--out", required=True)
    capture_parser.add_argument("--max-tokens", type=int, default=24)
    capture_parser.add_argument("--max-prompt-tokens", type=int, default=600)
    atlas_parser = sub.add_parser("atlas", help="count decode routing into an atlas")
    atlas_parser.add_argument("--trace", required=True)
    atlas_parser.add_argument("--set", default="atlas")
    atlas_parser.add_argument("--out", required=True)
    admit_parser = sub.add_parser("admit", help="choose a warm set and replay the held-out trace")
    admit_parser.add_argument("--atlas", required=True)
    admit_parser.add_argument("--trace", required=True)
    admit_parser.add_argument("--capacity", type=int, required=True)
    admit_parser.add_argument("--max-layer-experts", type=int, required=True)
    admit_parser.add_argument("--warm-fraction", type=float, default=0.75)
    admit_parser.add_argument("--eval-set", default="eval")
    admit_parser.add_argument("--fixed-ms", type=float, default=DEFAULT_FIXED_MS)
    admit_parser.add_argument("--miss-ms", type=float, default=DEFAULT_MISS_MS)
    admit_parser.add_argument("--out", required=True)
    run_parser = sub.add_parser("run", help="capture, build the atlas and admit in one step")
    run_parser.add_argument("--model", required=True)
    run_parser.add_argument("--prompts", required=True)
    run_parser.add_argument("--work", required=True)
    run_parser.add_argument("--capacity", type=int, required=True)
    run_parser.add_argument("--max-layer-experts", type=int, required=True)
    run_parser.add_argument("--warm-fraction", type=float, default=0.75)
    run_parser.add_argument("--max-tokens", type=int, default=24)
    run_parser.add_argument("--max-prompt-tokens", type=int, default=600)
    args = parser.parse_args(argv)
    try:
        if args.command == "capture":
            result = capture(args.model, load_prompts(args.prompts), args.out, args.max_tokens, args.max_prompt_tokens)
        elif args.command == "atlas":
            meta, calls = read_trace(args.trace)
            result = build_atlas(meta, calls, args.set)
            write_json(args.out, result)
        elif args.command == "admit":
            with open(args.atlas, encoding="utf-8") as handle:
                atlas = json.load(handle)
            if atlas.get("format") != ATLAS_FORMAT or atlas.get("version") != VERSION:
                raise Refused("atlas-invalid", "Not an %s version %d file." % (ATLAS_FORMAT, VERSION))
            meta, calls = read_trace(args.trace)
            result = admit(atlas, meta, calls, args.capacity, args.max_layer_experts, args.warm_fraction,
                           args.fixed_ms, args.miss_ms, args.eval_set)
            write_json(args.out, result)
        else:
            os.makedirs(args.work, exist_ok=True)
            prompts = load_prompts(args.prompts)
            trace = os.path.join(args.work, "trace.jsonl")
            captured = capture(args.model, prompts, trace, args.max_tokens, args.max_prompt_tokens)
            meta, calls = read_trace(trace)
            atlas = build_atlas(meta, calls, "atlas")
            write_json(os.path.join(args.work, "atlas.json"), atlas)
            admission = admit(atlas, meta, calls, args.capacity, args.max_layer_experts, args.warm_fraction,
                              eval_set="eval")
            write_json(os.path.join(args.work, "admission.json"), admission)
            result = {"capture": captured, "atlas": sha256_json(atlas), "atlasFile": os.path.join(args.work, "atlas.json"),
                      "admission": admission["decision"], "reason": admission["reason"],
                      "admissionFile": os.path.join(args.work, "admission.json")}
            write_json(os.path.join(args.work, "run.json"), result)
        print(json.dumps(result, sort_keys=True))
        return 0
    except Refused as refusal:
        print(json.dumps({"error": refusal.code, "message": refusal.message}), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
