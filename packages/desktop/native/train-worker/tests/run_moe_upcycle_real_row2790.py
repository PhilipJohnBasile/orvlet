# SPDX-License-Identifier: Apache-2.0
"""Row 2790 real run: upcycle Qwen3-0.6B to a 4-expert MoE, train its routers, compare held-out loss with the dense parent.

  ORVLET_ROW2790_MODEL=<mlx bf16 dense folder> python3 run_moe_upcycle_real_row2790.py <out.json> <scratch dir>
Run through `lane.sh gpu`. The router initialisation and expert count are written into the checkpoint's config; the
held-out loss is measured with mlx-lm's own loader on the dense parent, the untrained upcycle and the trained routers.
"""
import json
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_moe_upcycle as up  # noqa: E402

HELD = [
    "The lighthouse keeper logged the tide before the morning ferry arrived.",
    "A pilot boat crossed the eastern channel under a low fog bank.",
    "The harbor master counted forty crates on the north jetty.",
    "After the storm warning the crew inspected every mooring line.",
    "The customs clerk filed the cargo manifest at the end of the shift.",
    "Two lanterns were repaired in the salt warehouse before noon.",
]


def held_out_loss(folder):
    import mlx.core as mx
    import mlx.nn as nn
    from mlx_lm.utils import load

    model, tokenizer = load(folder)
    total, count = 0.0, 0
    for text in HELD:
        ids = tokenizer.encode(text) + [tokenizer.eos_token_id]
        tokens = mx.array([ids])
        loss = nn.losses.cross_entropy(model(tokens[:, :-1]).astype(mx.float32), tokens[:, 1:], reduction="mean")
        total += float(loss.item())
        count += 1
        mx.clear_cache()
    return total / max(1, count)


def write_data(directory):
    directory.mkdir(parents=True, exist_ok=True)
    sentences = []
    for subject in ("harbor master", "tide gauge", "night ferry", "salt warehouse", "pilot boat", "north jetty", "customs clerk", "old lighthouse"):
        for verb in ("recorded", "delayed", "inspected", "repaired", "signalled", "logged"):
            for tail in ("a rising tide at dawn", "the third mooring line", "forty crates of salt", "the eastern channel buoy"):
                sentences.append("The %s %s %s before the shift change." % (subject, verb, tail))
    rows = [{"text": " ".join(sentences[index:index + 3])} for index in range(0, len(sentences) - 2, 3)]
    train, valid = rows[: int(len(rows) * 0.8)], rows[int(len(rows) * 0.8):]
    for name, values in (("train", train), ("valid", valid)):
        (directory / (name + ".jsonl")).write_text("".join(json.dumps(row) + "\n" for row in values))
    return len(train), len(valid)


def expert_usage(folder, tokenizer_texts):
    """Mean routing probability per expert on the held-out texts (what the trained router learned)."""
    import mlx.core as mx
    from mlx_lm.utils import load

    model, tokenizer = load(folder)
    totals = []
    for text in tokenizer_texts:
        ids = mx.array([tokenizer.encode(text)])
        hidden = model.model.embed_tokens(ids)
        layer = model.model.layers[0]
        gates = mx.softmax(layer.mlp.gate(layer.post_attention_layernorm(hidden)), axis=-1)
        mx.eval(gates)
        totals.append(gates.mean(axis=(0, 1)))
    mean = mx.mean(mx.stack(totals), axis=0)
    mx.eval(mean)
    return [round(float(value), 4) for value in mean]


def main(out_path, scratch):
    import os

    source = os.environ["ORVLET_ROW2790_MODEL"]
    scratch = Path(scratch)
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    data = scratch / "data"
    train_rows, valid_rows = write_data(data)
    report = {"model": source, "scratch": str(scratch), "trainRows": train_rows, "validRows": valid_rows, "heldOutRows": len(HELD)}
    started = time.time()
    dense_loss = held_out_loss(source)
    report["denseParentLoss"] = dense_loss
    upcycled = str(scratch / "upcycled-4e")
    summary = up.upcycle(source, upcycled, experts=4, top_k=1, router_init="normal", seed=2790, expert_noise=0.002)
    report["upcycle"] = summary
    report["upcycle"]["seconds"] = round(time.time() - started, 1)
    report["upcycledUntrainedLoss"] = held_out_loss(upcycled)
    trained = str(scratch / "upcycled-4e-router-trained")
    started = time.time()
    router = up.train_router(upcycled, trained, str(data), steps=int(os.environ.get("ORVLET_ROW2790_STEPS", "100")), batch_size=2, learning_rate=1e-3, max_length=128, seed=2790)
    report["routerTraining"] = router
    report["routerTraining"]["seconds"] = round(time.time() - started, 1)
    report["upcycledTrainedLoss"] = held_out_loss(trained)
    report["expertUsageTrained"] = expert_usage(trained, HELD)
    report["checks"] = {
        "checkpointLoads": report["upcycledUntrainedLoss"] is not None,
        "routerTrained": router["lossMeanLastFive"] < router["lossMeanFirstFive"],
        "trainedCloserToDenseParent": abs(report["upcycledTrainedLoss"] - dense_loss) <= abs(report["upcycledUntrainedLoss"] - dense_loss),
    }
    Path(out_path).write_text(json.dumps(report, indent=2))
    print(json.dumps({key: report[key] for key in ("denseParentLoss", "upcycledUntrainedLoss", "upcycledTrainedLoss", "routerTraining", "expertUsageTrained", "checks")}, default=str), flush=True)
    return 0 if report["checks"]["checkpointLoads"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
