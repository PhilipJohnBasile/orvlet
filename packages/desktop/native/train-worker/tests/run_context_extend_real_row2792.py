# SPDX-License-Identifier: Apache-2.0
"""Row 2792 real run: extend a real checkpoint 2x with each RoPE method and measure at the extended length.

  ORVLET_ROW2792_MODEL=<mlx folder> python3 run_context_extend_real_row2792.py <out.json> [length] [methods] [seeds]
Run through `lane.sh gpu` with HF_HUB_OFFLINE=1. The unextended baseline is evaluated once on the same text, length,
depths and seeds; each method's candidate is accepted or refused by the thresholds below and the numbers are written
to <out.json>. Filler/perplexity text is English prose from the repository's own specs (no network).
"""
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_context_extend as ce

THRESHOLDS = {"minNeedleAccuracy": 0.6, "maxPerplexityRatio": 1.05}


def corpus(root, chars):
    parts, size = [], 0
    for path in sorted(Path(root).glob("*.md")):
        for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if len(line) > 40 and not line.startswith(("|", "```", "#", "-", "*")):
                parts.append(line)
                size += len(line) + 1
        if size >= chars:
            break
    return "\n".join(parts)


def main(out, length, methods, seeds):
    model = Path(os.environ["ORVLET_ROW2792_MODEL"])
    specs = Path(__file__).resolve().parents[5] / "specs"
    text = corpus(specs, int(length * 6))
    work = Path(tempfile.mkdtemp(prefix="row2792-"))
    result = {"model": str(model), "length": length, "seeds": list(seeds), "thresholds": THRESHOLDS, "textChars": len(text), "methods": {}}
    started = time.time()
    baseline = ce.evaluate(model, text, length, json.loads((model / "config.json").read_text())["max_position_embeddings"], seeds=seeds)
    result["baseline"] = {"ropeClass": baseline["ropeClass"], "perplexity": baseline["perplexity"],
                          "needleAccuracy": baseline["needle"]["accuracy"], "needlePerDepth": baseline["needle"]["perDepth"]}
    result["baselineSeconds"] = round(time.time() - started, 1)
    for method in methods:
        t0 = time.time()
        dst = work / method
        try:
            res = ce.extend_and_verify(model, dst, method, 2, text, length, THRESHOLDS, seeds=seeds, baseline=baseline)
            card = res["card"]
            entry = {"accepted": res["accepted"], "reasons": res["reasons"], "ropeClass": card["ropeClass"], "ropeScaling": card["ropeScaling"],
                     "extendedMaxPositions": card["extendedMaxPositions"], "perplexity": card["perplexity"]["extended"],
                     "perplexityRatio": card["perplexity"]["ratio"], "needleAccuracy": card["needle"]["extended"]["accuracy"],
                     "needlePerDepth": card["needle"]["extended"]["perDepth"], "cardFile": Path(res["cardPath"]).name}
            if res["accepted"]:
                entry["cardInConfig"] = json.loads((dst / "config.json").read_text())["orvlet_context_extension"]
            else:
                shutil.copy(res["cardPath"], Path(out).with_name("card-%s-refused.json" % method))
            if res["accepted"]:
                shutil.copy(res["cardPath"], Path(out).with_name("card-%s.json" % method))
        except ce.ExtendRefused as error:
            entry = {"refusedRequest": str(error)}
        entry["seconds"] = round(time.time() - t0, 1)
        result["methods"][method] = entry
        Path(out).write_text(json.dumps(result, indent=2))
        print(json.dumps({method: {k: entry.get(k) for k in ("accepted", "perplexityRatio", "needleAccuracy", "seconds")}}), flush=True)
    shutil.rmtree(work, ignore_errors=True)
    Path(out).write_text(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    out = sys.argv[1]
    length = int(sys.argv[2]) if len(sys.argv) > 2 else 81920
    methods = sys.argv[3].split(",") if len(sys.argv) > 3 else ["yarn", "linear", "ntk"]
    seeds = tuple(int(s) for s in sys.argv[4].split(",")) if len(sys.argv) > 4 else (1,)
    sys.exit(main(out, length, methods, seeds))
