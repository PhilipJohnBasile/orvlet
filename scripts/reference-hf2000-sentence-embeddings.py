#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Independent CPU reference for exact sentence encoders; never used by the app."""

import argparse
import hashlib
import json
from pathlib import Path
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--coverage", type=Path, required=True)
    parser.add_argument("--assets", type=Path, required=True)
    parser.add_argument("--ranks", type=int, nargs="+", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    import torch
    import transformers
    from transformers import AutoModel, AutoTokenizer
    from safetensors import safe_open

    report = {"reference": {"torch": torch.__version__, "transformers": transformers.__version__,
        "device": "cpu", "dtype": "float32"}, "vectorTolerance": 0.00001, "cosineTolerance": 0.000001,
        "productPolicy": "Complete decorated token windows, weighted by undecorated token count, final L2 normalization.",
        "models": []}
    rows = [json.loads(line) for line in args.coverage.read_text().splitlines()]
    for row in rows:
        if row["rank"] not in args.ranks:
            continue
        checkpoint = args.assets / row["repository"].replace("/", "--") / row["revision"]
        sentence = json.loads((checkpoint / "sentence_bert_config.json").read_text())
        pooling = json.loads((checkpoint / "1_Pooling/config.json").read_text())
        modules = json.loads((checkpoint / "modules.json").read_text())
        maximum = sentence["max_seq_length"]
        modes = [key for key, enabled in pooling.items() if key.startswith("pooling_mode_") and enabled is True]
        if len(modes) != 1 or modes[0] not in ["pooling_mode_mean_tokens", "pooling_mode_cls_token"]:
            raise RuntimeError("Reference requires the checkpoint's supported single pooling mode")
        tokenizer = AutoTokenizer.from_pretrained(checkpoint, local_files_only=True)
        model, loading = AutoModel.from_pretrained(checkpoint, local_files_only=True, dtype=torch.float32,
            attn_implementation="eager", output_loading_info=True)
        # This published nonpersistent buffer is consumed and validated independently.
        with safe_open(checkpoint / "model.safetensors", framework="pt", device="cpu") as weights:
            if "embeddings.position_ids" in weights.keys():
                actual = weights.get_tensor("embeddings.position_ids")
                expected = torch.arange(model.config.max_position_embeddings, dtype=torch.int64).reshape(1, -1)
                if not torch.equal(actual, expected):
                    raise RuntimeError("Published absolute position buffer differs")
        loading = {key: sorted(value) if isinstance(value, set) else value for key, value in loading.items()}
        if any(loading.get(key) for key in ("missing_keys", "mismatched_keys", "error_msgs")) or any(
            key != "embeddings.position_ids" for key in loading.get("unexpected_keys", [])):
            raise RuntimeError(f"Incomplete independent loading: {loading}")
        model.to("cpu").eval()
        if any(p.device.type != "cpu" or p.dtype != torch.float32 for p in model.parameters()):
            raise RuntimeError("Reference must remain float32 on CPU")
        texts = ["The cat sat on the mat.", "A cat was sitting on a rug.",
            "Quarterly revenue grew by eight percent.", "  CAF\u00c9 visitors in MONTR\u00c9AL enjoy tea.  ",
            "\u732b\u5750\u5728\u57ab\u5b50\u4e0a\u3002", "\u041a\u043e\u0448\u043a\u0430 \u0441\u0438\u0434\u0438\u0442 \u043d\u0430 \u043a\u043e\u0432\u0440\u0438\u043a\u0435.",
            "city " * (maximum + 3)]
        result = {"identity": row["identity"], "rank": row["rank"], "repository": row["repository"],
            "revision": row["revision"], "checkpoint": str(checkpoint), "maximumTokens": maximum,
            "lowercase": sentence.get("do_lower_case", False), "pooling": modes[0], "modules": modules,
            "loading": loading, "cases": [], "artifactHashes": {str(p.relative_to(checkpoint)):
                hashlib.sha256(p.read_bytes()).hexdigest() for p in checkpoint.rglob("*")
                if p.is_file() and ".cache" not in p.parts}}
        for text in texts:
            processed = text.strip().lower() if result["lowercase"] else text.strip()
            plain = tokenizer.encode(processed, add_special_tokens=False)
            boundary = tokenizer.encode("", add_special_tokens=True)
            if len(boundary) != 2 or tokenizer.encode(processed, add_special_tokens=True) != [boundary[0]] + plain + [boundary[1]]:
                raise RuntimeError("Checkpoint requires another boundary adapter")
            total = torch.zeros(model.config.hidden_size, dtype=torch.float64)
            token_count, windows = 0, []
            start = time.perf_counter()
            for offset in range(0, len(plain), maximum - 2):
                segment = plain[offset:offset + maximum - 2]
                ids = [boundary[0]] + segment + [boundary[1]]
                with torch.inference_mode():
                    hidden = model(input_ids=torch.tensor([ids]), attention_mask=torch.ones(1, len(ids), dtype=torch.int64),
                        token_type_ids=torch.zeros(1, len(ids), dtype=torch.int64)).last_hidden_state
                    pooled = hidden.mean(dim=1)[0] if modes[0] == "pooling_mode_mean_tokens" else hidden[0, 0]
                windows.append({"input_ids": ids, "originalPooledVector": pooled.tolist()})
                total += pooled.to(torch.float64) * max(1, len(segment))
                token_count += len(ids)
            vector = (total / torch.linalg.vector_norm(total)).tolist()
            result["cases"].append({"text": text, "processedText": processed, "tokens": token_count,
                "windows": windows, "vector": vector, "referenceSeconds": time.perf_counter() - start})
        report["models"].append(result)
        print(json.dumps({"rank": row["rank"], "cases": len(texts), "tokens": [c["tokens"] for c in result["cases"]], "loading": loading}), flush=True)
    if {r["rank"] for r in report["models"]} != set(args.ranks):
        raise RuntimeError("Not every requested exact checkpoint was reviewed")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
