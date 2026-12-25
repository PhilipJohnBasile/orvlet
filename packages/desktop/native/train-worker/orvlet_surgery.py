# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""One-shot driver for model surgery from the Train tab (specs/model-surgery-surface.md).

  python3 orvlet_surgery.py <config.json>

Runs a weight-space merge (orvlet_merge), an evolutionary merge search (orvlet_merge_search), a layer stack (orvlet_layer_stack) or a ranked layer prune (orvlet_layer_prune),
either as a read-only preview or as a build. Prints JSON lines: ``progress``, then ``surgery-result`` (or ``error`` with the
engine's own refusal message and exit code 2). Nothing here uses the network.
"""

import json
import math
import sys

from orvlet_context_extend import ExtendRefused
from orvlet_merge import MergeRefused
from orvlet_vocab_edit import VocabEditRefused
from orvlet_quant_export import ExportRefused
from orvlet_moe_upcycle import UpcycleRefused


def emit(event, **fields):
    print(json.dumps({"event": event, **fields}), flush=True)


def _mib(value):
    return "%.1f MiB" % (value / 2**20)


def merge_job(cfg):
    import orvlet_merge as merge

    models = cfg["models"]
    if cfg["preview"]:
        emit("progress", message="Checking that the checkpoints can be merged")
        checkpoints = [merge.Checkpoint(path) for path in models]
        base = merge.Checkpoint(cfg["base"]) if cfg.get("base") else None
        merge.validate(checkpoints, base, cfg["method"], cfg.get("weights"), dict(cfg.get("params") or {}))
        first = checkpoints[0]
        parameters = sum(math.prod(entry[3]) for entry in first.tensors.values())
        lines = ["%d checkpoints are compatible: same architecture, tensor names, shapes and tokenizer." % len(checkpoints),
                 "%d tensors, %d parameters per model; method %s%s." % (
                     len(first.tensors), parameters, cfg["method"], " against the base checkpoint" if base else "")]
        return {"kind": "merge", "lines": lines,
                "merge": {"tensorCount": len(first.tensors), "parameterCount": parameters, "modelCount": len(checkpoints)}}
    emit("progress", message="Merging tensors with %s" % cfg["method"])
    report = merge.merge(models, cfg["out"], cfg["method"], cfg.get("base"), cfg.get("weights"), dict(cfg.get("params") or {}))
    lines = ["Merged %d tensors with %s into the new model." % (report["tensorCount"], cfg["method"]),
             "Most different tensors (largest relative difference from the %s):" % ("base" if cfg.get("base") else "first model")]
    lines += ["  %s  %.5f" % (row["name"], row["maxRelativeDifference"]) for row in report["tensorsByDifference"][:8]]
    layers = list(report["layerMaxDifference"].items())[:5]
    lines.append("Layers that moved most: " + ", ".join("%s (%.5f)" % item for item in layers))
    lines.append("Full report: merge_report.json in the new model folder.")
    return {"kind": "merge", "lines": lines}


def stack_job(cfg):
    import orvlet_layer_stack as stack

    emit("progress", message="Planning the stacked model" if cfg["preview"] else "Building the stacked model")
    summary = stack.plan(cfg["model"], cfg["ranges"]) if cfg["preview"] else stack.build(cfg["model"], cfg["ranges"], cfg["out"])
    kv_before, kv_after = summary.get("kvCacheBytesPerTokenBefore"), summary.get("kvCacheBytesPerTokenAfter")
    lines = ["%d -> %d layers." % (summary["layersBefore"], summary["layersAfter"]),
             "Parameters %d -> %d (%+.1f%%)." % (summary["parametersBefore"], summary["parametersAfter"],
                                                100 * (summary["parameterGrowthRatio"] - 1)),
             "Weights %s -> %s." % (_mib(summary["weightBytesBefore"]), _mib(summary["weightBytesAfter"]))]
    if kv_before and kv_after:
        lines.append("KV cache per token %d -> %d bytes." % (kv_before, kv_after))
    lines.append("Layer order: " + ", ".join(str(i) for i in summary["layerOrder"]))
    keep = ("layersBefore", "layersAfter", "parametersBefore", "parametersAfter", "weightBytesBefore", "weightBytesAfter")
    block = {key: summary[key] for key in keep}
    block["kvCacheBytesPerTokenBefore"] = kv_before
    block["kvCacheBytesPerTokenAfter"] = kv_after
    return {"kind": "stack", "lines": lines, "stack": block}


def prune_job(cfg):
    import orvlet_layer_prune as prune

    emit("progress", message="Ranking layers by the loss increase on your data" if cfg["preview"] else "Ranking layers and building the pruned model")
    report = prune.prune(cfg["model"], cfg["dataset"], cfg["targetLayers"], None if cfg["preview"] else cfg["out"], cfg["mode"],
                         cfg["keepFirst"], cfg["keepLast"], cfg["maxLength"], 0.25, cfg["healIters"], rank_only=cfg["preview"])
    measured, predicted = report["measured"], report["predicted"]
    lines = ["Remove layers %s (%d -> %d layers)." % (report["removedLayers"], report["layersBefore"], report["layersAfter"]),
             "Predicted loss change %+.4f; measured %+.4f on the ranking data and %+.4f on held-out data." % (
                 predicted["lossChange"], measured["rankingLossChange"], measured["heldOutLossChange"]),
             "Cheapest layers to remove: " + ", ".join("%d (%+.4f)" % (r["layer"], r["lossDelta"]) for r in report["ranking"][:6])]
    if "healing" in report:
        lines.append("Healing restored %s of the held-out loss." % report["healing"].get("fractionRestored"))
    return {"kind": "prune", "lines": lines,
            "prune": {"layersBefore": report["layersBefore"], "layersAfter": report["layersAfter"],
                      "ranking": report["ranking"], "removedLayers": report["removedLayers"],
                      "predictedLossChange": predicted["lossChange"],
                      "measuredRankingLossChange": measured["rankingLossChange"],
                      "measuredHeldOutLossChange": measured["heldOutLossChange"]}}


def context_job(cfg):
    import orvlet_context_extend as extend
    from pathlib import Path

    emit("progress", message="Extending context with %s x%s and checking at %d tokens" % (cfg["method"], cfg["factor"], cfg["length"]))
    thresholds = {key: cfg[key] for key in ("minNeedleAccuracy", "maxPerplexityRatio", "maxPerplexity") if cfg.get(key) is not None}
    outcome = extend.extend_and_verify(cfg["model"], cfg["out"], cfg["method"], cfg["factor"],
                                       Path(cfg["text"]).read_text(encoding="utf-8"), cfg["length"], thresholds)
    card = outcome["card"]
    ppl, base_ppl = card["perplexity"]["extended"]["perplexity"], card["perplexity"]["baseline"]["perplexity"]
    needle, base_needle = card["needle"]["extended"]["accuracy"], card["needle"]["baseline"]["accuracy"]
    ratio = card["perplexity"]["ratio"]
    lines = ["%s: %s factor %s checked at %d tokens (original window %d, extended %d)." % (
                 "ACCEPTED" if outcome["accepted"] else "REFUSED", card["method"], card["factor"], card["checkedLength"],
                 card["originalMaxPositions"], card["extendedMaxPositions"]),
             "Needle accuracy %.3f (unextended baseline %.3f); perplexity %.3f (baseline %.3f, ratio %s)." % (
                 needle, base_needle, ppl, base_ppl, "n/a" if ratio is None else "%.3f" % ratio)]
    lines += ["Reason: " + reason for reason in outcome["reasons"]]
    lines.append("Card: " + outcome["cardPath"])
    return {"kind": "context", "lines": lines,
            "context": {"accepted": outcome["accepted"], "reasons": outcome["reasons"], "cardPath": outcome["cardPath"],
                        "needleAccuracy": needle, "baselineNeedleAccuracy": base_needle, "perplexity": ppl,
                        "baselinePerplexity": base_ppl, "perplexityRatio": ratio}}


def upcycle_job(cfg):
    import orvlet_moe_upcycle as upcycle

    emit("progress", message="Upcycling %s to %d experts and training the routers" % (cfg["model"], cfg["experts"]))
    report = upcycle.upcycle_and_train(cfg["model"], cfg["out"], cfg["data"], cfg["experts"], cfg["topK"], cfg["routerInit"],
                                       cfg["steps"], max_length=cfg["maxLength"], emit=lambda event: emit(event.pop("event"), **event))
    delta = report["trainedLoss"] - report["denseLoss"]
    lines = ["Upcycled to %d experts (top %d), router initialised %r, %d routers trained for %d steps on %d rows." % (
                 report["experts"], report["topK"], report["routerInit"], report["routerLayers"], report["steps"], report["trainRows"]),
             "Held-out loss on %d unseen rows: dense parent %.4f, untrained upcycle %.4f, router-trained %.4f (%+.4f against the dense parent)." % (
                 report["heldOutRows"], report["denseLoss"], report["upcycledLoss"], report["trainedLoss"], delta),
             "Router training loss %.4f -> %.4f." % (report["trainLossFirst"], report["trainLossLast"])]
    return {"kind": "upcycle", "lines": lines, "upcycle": {key: report[key] for key in (
        "experts", "topK", "routerInit", "routerLayers", "trainRows", "heldOutRows", "steps", "denseLoss", "upcycledLoss",
        "trainedLoss", "trainLossFirst", "trainLossLast")}}


def quantize_job(cfg):
    import orvlet_quant_export as quant

    emit("progress", message="Quantizing with %s %d-bit group %d, then scoring the written file on held-out rows" % (cfg["method"].upper(), cfg["bits"], cfg["groupSize"]))
    summary = quant.export_checked(cfg["model"], cfg["out"], cfg["method"], cfg["bits"], cfg["groupSize"], cfg["calibration"],
                                   cfg["calibrationRows"], cfg["maxLength"], emit=lambda event: event.get("event") != "layer" and emit(event.pop("event"), **event))
    measurement, verdict = summary["measurement"], summary["acceptance"]
    lines = ["%s: %s %d-bit group %d over %d linear layers." % ("ACCEPTED" if verdict["accepted"] else "REFUSED", cfg["method"].upper(), cfg["bits"], cfg["groupSize"], summary["layerCount"]),
             "Held-out loss %.4f vs source %.4f (ratio %.3f); mean KL %.4f (plain round-to-nearest %.4f, allowed %.4f) on %d held-out rows." % (
                 measurement["exportLoss"], measurement["sourceLoss"], measurement["lossRatio"], measurement["meanKL"],
                 measurement["rtnMeanKL"], verdict["allowedKL"], measurement["heldOutRows"])]
    lines += ["Reason: " + reason for reason in verdict["reasons"]]
    return {"kind": "quantize", "lines": lines,
            "quantize": {"accepted": verdict["accepted"], "reasons": verdict["reasons"], "method": cfg["method"], "bits": cfg["bits"],
                         "groupSize": cfg["groupSize"], "layerCount": summary["layerCount"], "heldOutRows": measurement["heldOutRows"],
                         "sourceLoss": measurement["sourceLoss"], "exportLoss": measurement["exportLoss"], "lossRatio": measurement["lossRatio"],
                         "meanKL": measurement["meanKL"], "rtnMeanKL": measurement["rtnMeanKL"], "allowedKL": verdict["allowedKL"]}}


def vocab_job(cfg):
    import orvlet_vocab_edit as vocab

    if cfg["operation"] == "extend":
        emit("progress", message="Adding %d tokens and checking the tokenizer round trip" % len(cfg["tokens"]))
        report = vocab.extend(cfg["model"], cfg["out"], cfg["tokens"])
        lines = ["Added %d tokens; embedding rows %d -> %d." % (len(cfg["tokens"]), report["oldRows"], report["newRows"])]
    else:
        emit("progress", message="Transplanting the donor tokenizer and checking the round trip")
        report = vocab.transplant(cfg["model"], cfg["donor"], cfg["out"])
        lines = ["Transplanted the donor tokenizer: embedding rows %d -> %d." % (report["oldRows"], report["newRows"])]
    gate = report["roundTrip"]
    lines.append("Round-trip gate passed: %d texts, %d failures." % (gate["texts"], gate["failures"]))
    return {"kind": "vocab", "lines": lines,
            "vocab": {"oldRows": report["oldRows"], "newRows": report["newRows"], "roundTripTexts": gate["texts"], "roundTripFailures": gate["failures"]}}


def search_job(cfg):
    import orvlet_merge_search as search

    def on_candidate(entry):
        emit("candidate", **entry)

    emit("progress", message="Searching merge weights on your held-out set")
    memory = cfg.get("maxMemoryMb")
    recipe = search.search(cfg["models"], cfg["dataset"], cfg["out"], tuple(cfg["methods"]), cfg["seed"], cfg["maxCandidates"],
                           cfg["maxSeconds"], int(memory * 2**20) if memory else None, max_length=cfg.get("maxLength", 256), progress=on_candidate)
    best, base = recipe["best"], recipe["baseline"]
    lines = ["Tried %d candidates (%s); best is candidate %d with held-out loss %.4f versus %.4f for the equal-weight merge." % (
                 len(recipe["candidates"]), recipe["stopReason"].replace("-", " "), best["index"], best["score"], base["score"]),
             "Best recipe: %s%s." % (best["merge"]["method"], " weights " + ", ".join("%.4f" % w for w in best["merge"]["weights"]) if best["merge"]["weights"] else " " + json.dumps(best["merge"]["params"])),
             "Replay: " + recipe["replayCommand"], "Full recipe: recipe.json in the new model folder."]
    block = {"baselineScore": base["score"], "bestScore": best["score"], "bestIndex": best["index"], "stopReason": recipe["stopReason"],
             "outputSha256": best["outputSha256"], "replayCommand": recipe["replayCommand"],
             "candidates": [{"index": c["index"], "method": c["method"], "weights": c["weights"] or [], "score": c["score"]} for c in recipe["candidates"]]}
    return {"kind": "search", "lines": lines, "search": block}


JOBS = {"search": search_job, "merge": merge_job, "stack": stack_job, "prune": prune_job, "context": context_job, "vocab": vocab_job, "quantize": quantize_job, "upcycle": upcycle_job}


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    with open(argv[0], encoding="utf-8") as handle:
        cfg = json.load(handle)
    try:
        result = JOBS[cfg["kind"]](cfg)
    except (MergeRefused, ExtendRefused, VocabEditRefused, ExportRefused, UpcycleRefused) as error:
        emit("error", message=str(error))
        return 2
    except Exception as error:  # noqa: BLE001 - the Train tab shows the message
        emit("error", message="%s: %s" % (type(error).__name__, error))
        return 1
    emit("surgery-result", result=result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
