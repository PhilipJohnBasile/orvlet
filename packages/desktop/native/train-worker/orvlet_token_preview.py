# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Training token preview (row 2800, specs/train-token-preview-row2800.md).

Tokenizes a training JSONL exactly as `orvlet_train.py` does -- mlx-lm's own `create_dataset` and `CacheDataset`
with the model's own tokenizer and chat template -- and reports, without loading any weights, which tokens the
loss covers, which samples the context limit cuts, and how many sequences packing would build.

Usage: orvlet_token_preview.py <request.json>   (request fields are documented in the spec; result goes to
`resultPath` as JSON and a `{"event":"completed"}` line is printed; failures print `{"event":"error"}`).
"""

import json
import sys
import types
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

MAX_SAMPLE_ROWS = 500
MAX_VIEW_SAMPLES = 3
MAX_VIEW_TOKENS = 256
SPAN_LIMIT_PER_SAMPLE = 8


def load_rows(data_path):
    path = Path(data_path)
    if path.is_dir():
        path = path / "train.jsonl"
    with open(path, "r", encoding="utf-8") as handle:
        rows = [json.loads(line) for line in handle if line.strip()]
    if not rows:
        raise ValueError("The dataset has no rows.")
    return rows


def trained_span(token_count, offset, max_seq_length):
    """Token indices [start, end) the loss covers after truncation.

    mlx-lm's loss scores target step `s` (the token at index `s`) when `offset <= s <= kept`, over steps 1..kept-1,
    so index 0 is never a target and everything before the prompt offset is masked.
    """
    kept = min(token_count, max_seq_length)
    start = max(1, offset)
    return kept, start, max(start, kept)


def build_preview(tokenizer, rows, *, max_seq_length, mask_prompt, sequence_packing, batch_size):
    from mlx_lm.tuner.datasets import CacheDataset, create_dataset

    if not isinstance(max_seq_length, int) or max_seq_length < 2:
        raise ValueError("The context limit must be at least two tokens.")
    sample = rows[0]
    if "chosen" in sample and "rejected" in sample:
        raise ValueError("Preference rows are tokenized as chosen and rejected pairs; the token preview covers chat, completion and text rows.")
    config = types.SimpleNamespace(mask_prompt=bool(mask_prompt))
    dataset = CacheDataset(create_dataset(rows, tokenizer, config))

    samples, views = [], []
    totals = {"tokens": 0, "kept": 0, "trained": 0, "truncated": 0, "untrained": 0, "dropped": 0, "longest": 0}
    packable = []
    for index in range(len(dataset)):
        tokens, offset = dataset[index]
        count = len(tokens)
        kept, start, end = trained_span(count, int(offset), max_seq_length)
        trained = end - start if kept >= 2 else 0
        if trained == 0:
            start = end = 0
        truncated = count > max_seq_length
        totals["tokens"] += count
        totals["kept"] += kept
        totals["trained"] += trained
        totals["dropped"] += count - kept
        totals["longest"] = max(totals["longest"], count)
        totals["truncated"] += truncated
        totals["untrained"] += trained == 0
        if trained > 0:
            packable.append((tokens, int(offset)))
        samples.append(
            {
                "index": index,
                "tokens": count,
                "promptTokens": min(int(offset), count),
                "trainedTokens": trained,
                "keptTokens": kept,
                "droppedTokens": count - kept,
                "truncated": truncated,
                "noTrainedTokens": trained == 0,
                "trainedSpans": [[start, end]] if trained else [],
            }
        )
        flagged = truncated or trained == 0
        if len(views) < MAX_VIEW_SAMPLES and (flagged or len(views) < 1):
            shown = min(count, MAX_VIEW_TOKENS)
            pieces = [tokenizer.decode([token]) for token in tokens[:shown]]
            views.append(
                {
                    "index": index,
                    "tokens": [{"text": piece, "trained": start <= position < end} for position, piece in enumerate(pieces)],
                    "shownTokens": shown,
                    "totalTokens": count,
                }
            )

    packed = None
    if sequence_packing:
        from orvlet_sequence_packing import pack_examples

        # Same call as PackedBatchOrder: samples that keep no trained token are reported above, and training refuses them.
        if packable:
            packed = len(pack_examples(packable, max_seq_length, minimum_packs=min(int(batch_size), len(packable))))
        else:
            packed = 0

    # Show flagged samples first, then the rest in dataset order, within the row cap.
    ordered = [s for s in samples if s["truncated"] or s["noTrainedTokens"]] + [s for s in samples if not (s["truncated"] or s["noTrainedTokens"])]
    return {
        "maskMode": "assistant-only" if mask_prompt else "all",
        "maxSequenceLength": max_seq_length,
        "samples": len(samples),
        "totalTokens": totals["tokens"],
        "keptTokens": totals["kept"],
        "trainedTokens": totals["trained"],
        "droppedTokens": totals["dropped"],
        "truncatedSamples": totals["truncated"],
        "samplesWithoutTrainedTokens": totals["untrained"],
        "longestSampleTokens": totals["longest"],
        "packedSequences": packed,
        "rows": ordered[:MAX_SAMPLE_ROWS],
        "rowsOmitted": max(0, len(ordered) - MAX_SAMPLE_ROWS),
        "views": views,
    }


def run(request):
    from mlx_lm.tokenizer_utils import load as load_tokenizer

    tokenizer = load_tokenizer(Path(request["modelPath"]), {"trust_remote_code": False})
    rows = load_rows(request["dataPath"])
    return build_preview(
        tokenizer,
        rows,
        max_seq_length=int(request["maxSequenceLength"]),
        mask_prompt=bool(request.get("maskPrompt", False)),
        sequence_packing=bool(request.get("sequencePacking", False)),
        batch_size=int(request.get("batchSize", 1)),
    )


def main(argv):
    try:
        with open(argv[1], "r", encoding="utf-8") as handle:
            request = json.load(handle)
        result = run(request)
        with open(request["resultPath"], "w", encoding="utf-8") as handle:
            json.dump(result, handle)
        print(json.dumps({"event": "completed", "samples": result["samples"]}), flush=True)
        return 0
    except Exception as error:  # reported as a worker event; Main shows the message
        print(json.dumps({"event": "error", "message": str(error)}), flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
