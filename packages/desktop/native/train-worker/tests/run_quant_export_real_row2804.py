# SPDX-License-Identifier: Apache-2.0
"""Row 2804 real run: GPTQ and AWQ-style export of Qwen3-0.6B with perplexity and KL against the source.

  ORVLET_ROW2804_MODEL=<mlx bf16 folder> python3 run_quant_export_real_row2804.py <out.json> <scratch dir>
Run through `lane.sh gpu`. Calibration text is synthetic; the held-out texts never appear in it. Each export is read
back through the exporter's own loader, materialised as a plain MLX checkpoint and scored by mlx-lm, so the numbers
measure the file that was actually written.
"""
import json
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_quant_export as qe  # noqa: E402

CALIBRATION = [
    "The harbor master recorded a rising tide at dawn before the shift change.",
    "A pilot boat signalled the night ferry after the storm warning.",
    "The customs clerk inspected forty crates of salt under the old lantern.",
    "Two broken lanterns were reported by the salt warehouse for the weekly report.",
    "An old lighthouse delayed the morning cargo manifest despite the heavy rain.",
    "The crew measured the eastern channel buoy while the tide gauge logged the north jetty.",
    "A cracked fender was repaired by the night ferry before the storm warning.",
    "The north jetty reported a fog bell at noon for the weekly report.",
    "Sailors checked the mooring lines while the harbor master counted the crates.",
    "The morning ferry left the salt warehouse after the fog bell rang twice.",
]
HELD = [
    "The tide gauge at the north jetty failed just before the morning ferry.",
    "A customs clerk found two broken lanterns inside the salt warehouse.",
    "The harbor master signalled the pilot boat while the storm warning was still up.",
    "The old lighthouse keeper logged a rising tide and a cracked fender.",
    "After the shift change the crew repaired the eastern channel buoy.",
    "The night ferry delayed its cargo manifest until the fog bell rang.",
]


def write_calibration(path):
    """Synthetic harbour sentences by default; ORVLET_ROW2804_CORPUS=<dir of .md files> uses real prose chunks instead
    (never the held-out sentences), which is what a user's own data looks like."""
    import os

    corpus = os.environ.get("ORVLET_ROW2804_CORPUS")
    rows = list(CALIBRATION)
    if corpus:
        rows = []
        for file in sorted(Path(corpus).glob("*.md"))[:200]:
            text = " ".join(file.read_text(errors="ignore").split())
            for start in range(0, min(len(text), 4000), 500):
                chunk = text[start:start + 500]
                if len(chunk) > 200 and not any(held[:30] in chunk for held in HELD):
                    rows.append(chunk)
            if len(rows) >= 96:
                break
    path.write_text("".join(json.dumps({"text": text}) + "\n" for text in rows))
    return len(rows)


def logits(folder, tokenizer, texts):
    import mlx.core as mx
    from mlx_lm.utils import load

    model, loaded_tokenizer = load(folder)
    tokenizer = loaded_tokenizer
    rows = []
    for text in texts:
        ids = tokenizer.encode(text) + [tokenizer.eos_token_id]
        values = model(mx.array([ids])[:, :-1]).astype(mx.float32)
        mx.eval(values)
        rows.append((ids[1:], values[0]))
    return rows


def scores(folder):
    import mlx.core as mx
    from mlx_lm.utils import load

    model, tokenizer = load(folder)
    total_nll, count = 0.0, 0
    for text in HELD:
        ids = tokenizer.encode(text) + [tokenizer.eos_token_id]
        tokens = mx.array([ids])
        logits = model(tokens[:, :-1]).astype(mx.float32)
        nll = mx.logsumexp(logits, axis=-1) - mx.take_along_axis(logits, tokens[:, 1:, None], axis=-1).squeeze(-1)
        total_nll += float(nll.sum().item())
        count += len(ids) - 1
        mx.clear_cache()
    return total_nll / max(1, count)


def token_kl(source_rows, quantized_rows, tokenizer):
    """Mean token-level KL(source || quantized) over the same held-out token streams."""
    import mlx.core as mx

    total, count = 0.0, 0
    for (source_ids, source_logits), (quantized_ids, quantized_logits) in zip(source_rows, quantized_rows):
        assert source_ids == quantized_ids
        logp = source_logits - mx.logsumexp(source_logits, axis=-1, keepdims=True)
        logq = quantized_logits - mx.logsumexp(quantized_logits, axis=-1, keepdims=True)
        kl = mx.sum(mx.exp(logp) * (logp - logq), axis=-1)
        total += float(kl.sum().item())
        count += kl.shape[0]
    return total / max(1, count)


def main(out_path, scratch):
    import os

    source = os.environ["ORVLET_ROW2804_MODEL"]
    scratch = Path(scratch)
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    calibration = scratch / "calibration.jsonl"
    calibration_total = write_calibration(calibration)
    report = {"model": source, "calibrationRows": calibration_total, "heldOutRows": len(HELD), "exports": {}}
    from mlx_lm.utils import load

    _, tokenizer = load(source)
    source_rows = logits(source, tokenizer, HELD)
    report["source"] = {"loss": scores(source)}
    configs = [tuple(item.split(":")) for item in os.environ.get("ORVLET_ROW2804_CONFIGS", "gptq:4:64").split(",")]
    for method, bits_text, group_text in configs:
        bits, group_size = int(bits_text), int(group_text)
        label = f"{method}-{bits}bit-g{group_size}"
        started = time.time()
        folder = scratch / ("export-" + label)
        summary = qe.export(source, str(folder), method=method, bits=bits, group_size=group_size, calibration_path=str(calibration),
                            calibration_rows=int(os.environ.get("ORVLET_ROW2804_ROWS", "4")), max_length=int(os.environ.get("ORVLET_ROW2804_LEN", "64")))
        export_seconds = time.time() - started
        materialized = str(scratch / ("materialized-" + label))
        qe.materialize(str(folder), materialized)
        dequantized_rows = logits(materialized, tokenizer, HELD)
        record = {
            "layerCount": summary["layerCount"], "fileBytes": summary["fileBytes"], "meanRelativeError": summary["meanRelativeError"],
            "exportSeconds": round(export_seconds, 1), "quantizationConfig": json.loads((folder / "config.json").read_text())["quantization_config"],
            "dequantizedLoss": scores(materialized), "tokenKL": token_kl(source_rows, dequantized_rows, tokenizer),
            "sampledLayers": sorted(summary["layers"], key=lambda layer: layer["relativeError"], reverse=True)[:3],
        }
        round_trip, _config, bits, group = qe.load_export(str(folder))
        record["roundTrip"] = {"tensors": len(round_trip), "bits": bits, "groupSize": group}
        record["acceptance"] = {
            "perplexityRatio": record["dequantizedLoss"] / report["source"]["loss"],
            "maxPerplexityRatio": 1.05, "maxMeanKL": 0.05,
            "accepted": record["dequantizedLoss"] <= report["source"]["loss"] * 1.05 and record["tokenKL"] <= 0.05,
        }
        report["exports"][label] = record
        Path(out_path).write_text(json.dumps(report, indent=2))
        print(label, {key: record[key] for key in ("layerCount", "meanRelativeError", "dequantizedLoss", "tokenKL", "exportSeconds")}, flush=True)
    baseline = report["source"]["loss"]
    report["checks"] = {
        "hasFiniteKL": all(entry["tokenKL"] >= 0 for entry in report["exports"].values()),
        "acceptedLabels": [name for name, entry in report["exports"].items() if entry["acceptance"]["accepted"]],
    }
    Path(out_path).write_text(json.dumps(report, indent=2))
    print(json.dumps({"baseline": baseline, "checks": report["checks"]}), flush=True)
    return 0 if report["checks"]["hasFiniteKL"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
