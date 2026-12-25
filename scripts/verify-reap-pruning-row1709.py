#!/usr/bin/env python3
"""Independent verification of a routed-expert (REAP) pruning artifact (row 1709).

Reads the worker's saliency and report, re-derives the kept experts from the recorded policy,
checks every expert-axis tensor shape in the written safetensors headers, re-checks the recorded
hashes and loss ratio, and exits non-zero on any mismatch. It loads no weights and needs no MLX.
See specs/structured-pruning-row1561.md, "Routed-expert (REAP) pruning (row 1709)".
"""

import argparse
import hashlib
import json
import os
import struct
import sys

EXPERT_MARKERS = (".mlp.switch_mlp.", ".mlp.experts.", ".ffn.experts.")


def expert_axis(name):
    return any(marker in name for marker in EXPERT_MARKERS) or ".mlp.gate." in name


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def read_json(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def headers(directory):
    """Tensor name -> shape, from every safetensors shard's JSON header."""
    index_path = os.path.join(directory, "model.safetensors.index.json")
    files = [os.path.join(directory, "model.safetensors")]
    if os.path.exists(index_path):
        weight_map = read_json(index_path).get("weight_map") or {}
        files = sorted({os.path.join(directory, name) for name in weight_map.values()})
    found = {}
    for path in files:
        if not os.path.exists(path):
            raise SystemExit("missing weight file %s" % path)
        with open(path, "rb") as handle:
            length = struct.unpack("<Q", handle.read(8))[0]
            header = json.loads(handle.read(length))
        for name, entry in header.items():
            if name != "__metadata__":
                found[name] = entry["shape"]
    return found


def scores(bucket):
    counts = bucket.get("counts") or [0] * len(bucket.get("reap_sum") or bucket.get("score_sum") or [])
    if bucket.get("reap_sum"):
        return [value / count if count else 0.0 for value, count in zip(bucket["reap_sum"], counts)]
    if bucket.get("score_sum"):
        return [value / count if count else 0.0 for value, count in zip(bucket["score_sum"], counts)]
    return [float(value) for value in counts]


def rebuild_plan(saliency, policy, before):
    fraction = policy["experts"]["removeFraction"]
    keep_count = max(1, round(before * (1.0 - fraction)))
    min_keep = policy["experts"].get("minKeepPerProtectedFacet", 8)
    protected_facets = policy["experts"].get("protectedFacets") or []
    plan = {}
    for key, data in saliency["layers"].items():
        values = scores(data)
        ranked = sorted(range(before), key=lambda index: (-values[index], index))
        protected = set()
        for facet in protected_facets:
            bucket = (data.get("facets") or {}).get(facet)
            if not bucket:
                continue
            values = scores(bucket)
            counts = bucket.get("counts") or [0] * before
            take = min(min_keep, sum(1 for count in counts if count > 0))
            protected.update(sorted(range(before), key=lambda index: (-values[index], index))[:take])
        keep = set(protected)
        for index in ranked:
            if len(keep) >= keep_count:
                break
            keep.add(index)
        plan[int(key)] = sorted(keep)
    return keep_count, plan


def verify(source, pruned, saliency_path, report_path, calibration=None, held_out=None):
    report = read_json(report_path)
    report = report.get("pruningReport") or report
    result = report.get("result") or report
    structure = result["structure"]
    policy = result["policy"]
    config = read_json(os.path.join(pruned, "config.json"))
    source_config = read_json(os.path.join(source, "config.json"))
    saliency = read_json(saliency_path)
    checks = []

    def check(name, passed, detail):
        checks.append({"name": name, "pass": bool(passed), "detail": detail})

    before, after = structure["experts"]["before"], structure["experts"]["after"]
    check("config.num_experts", config.get("num_experts") == after,
          "config %r, report %d" % (config.get("num_experts"), after))
    check("config.source.num_experts", source_config.get("num_experts") == before,
          "source config %r, report %d" % (source_config.get("num_experts"), before))
    check("config.model_type", config.get("model_type") == source_config.get("model_type"),
          "%r == %r" % (config.get("model_type"), source_config.get("model_type")))
    keep_count, expected = rebuild_plan(saliency, policy, before)
    check("keep_count", keep_count == after, "re-derived %d, report %d" % (keep_count, after))

    recorded = config.get("orvlet_reap") or {}
    layers = {int(entry["layer"]): entry["keep"] for entry in recorded.get("layers") or []}
    check("orvlet_reap.layers", sorted(layers) == sorted(expected),
          "config %s, saliency %s" % (sorted(layers), sorted(expected)))
    mismatched = [layer for layer in expected if layers.get(layer) != expected[layer]]
    check("orvlet_reap.keep_lists", not mismatched, "mismatched layers %s" % mismatched)
    removed = {layer: [index for index in range(before) if index not in keep] for layer, keep in expected.items()}
    check("removed_counts", all(len(keep) == after for keep in expected.values()),
          "kept per layer %s" % sorted({len(keep) for keep in expected.values()}))
    check("removed_nonempty", all(removed.values()), "each routed layer removes at least one expert")

    source_headers, pruned_headers = headers(source), headers(pruned)
    expert_axis_bad = []
    for name, shape in pruned_headers.items():
        if expert_axis(name) and (".mlp.switch_mlp." in name or ".mlp.gate." in name):
            if not shape or shape[0] != after:
                expert_axis_bad.append((name, shape))
    check("pruned_expert_axis", not expert_axis_bad, "tensors with a leading axis != %d: %s" % (after, expert_axis_bad[:4]))
    missing = [name for name in source_headers if name not in pruned_headers and not expert_axis(name)]
    check("pruned_tensor_set", not missing, "missing tensors: %s" % missing[:4])
    changed = [name for name, shape in source_headers.items()
               if name in pruned_headers and not expert_axis(name) and pruned_headers[name] != shape]
    check("dense_tensor_shapes", not changed, "changed dense shapes: %s" % changed[:4])

    check("saliency_sha256", result["structure"]["experts"].get("saliencySHA256") == sha256(saliency_path),
          "file %s" % sha256(saliency_path))
    if calibration:
        check("calibration_sha256", result.get("calibration", {}).get("sha256") == sha256(calibration),
              "file %s" % sha256(calibration))
    if held_out:
        check("held_out_sha256", result.get("heldOut", {}).get("sha256") == sha256(held_out),
              "file %s" % sha256(held_out))

    ratio = result["pruned"]["loss"] / result["original"]["loss"]
    floor = policy["qualityFloor"]["maxLossRatio"]
    check("loss_ratio_arithmetic", abs(ratio - result["comparison"]["lossRatio"]) < 1e-5,
          "computed %.6f, recorded %r" % (ratio, result["comparison"]["lossRatio"]))
    decision = result.get("decision") or report.get("decision")
    check("loss_ratio_floor", (decision == "accepted") == (ratio <= floor),
          "ratio %.6f, floor %.3f, decision %s" % (ratio, floor, decision))
    if "promoted" in report:
        check("promotion", report["promoted"] == (decision == "accepted"),
              "promoted %r, decision %s" % (report["promoted"], decision))

    summary = {
        "sourceExperts": before, "keptExperts": after, "removedPerLayer": before - after,
        "moeLayers": len(expected), "protectedFacets": policy["experts"].get("protectedFacets") or [],
        "minKeepPerProtectedFacet": policy["experts"].get("minKeepPerProtectedFacet", 8),
        "originalLoss": result["original"]["loss"], "prunedLoss": result["pruned"]["loss"],
        "lossRatio": round(ratio, 6), "floor": floor,
        "sourceWeightBytes": result["original"]["weightMemoryBytes"],
        "prunedWeightBytes": result["pruned"]["weightMemoryBytes"],
        "weightRatio": round(result["pruned"]["weightMemoryBytes"] / result["original"]["weightMemoryBytes"], 6),
    }
    return {"format": "orvlet.reap-verification", "version": 1, "ok": all(c["pass"] for c in checks),
            "summary": summary, "checks": checks}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Verify a REAP pruning artifact (row 1709).")
    parser.add_argument("--source", required=True)
    parser.add_argument("--pruned", required=True)
    parser.add_argument("--saliency", required=True)
    parser.add_argument("--report", required=True)
    parser.add_argument("--calibration")
    parser.add_argument("--held-out")
    parser.add_argument("--out")
    args = parser.parse_args(argv)
    result = verify(args.source, args.pruned, args.saliency, args.report, args.calibration, args.held_out)
    text = json.dumps(result, indent=1, sort_keys=True) + "\n"
    if args.out:
        with open(args.out, "w", encoding="utf-8") as handle:
            handle.write(text)
    print(text)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
