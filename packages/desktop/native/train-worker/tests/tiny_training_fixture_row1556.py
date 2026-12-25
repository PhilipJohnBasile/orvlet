# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Builds a tiny random Llama model, a character tokenizer and a small text dataset (row 1556 tests).

Usage: tiny_training_fixture_row1556.py <model-dir> <data-dir> [text|preference|unary]
``text`` (default): 95 printable characters and plain-text SFT rows. ``preference``: the same model with DPO
rows. ``unary``: a vocabulary of only the letter ``a`` and GRPO rows, so a random model hits the expected
answer often enough to produce reward variance.
Deterministic: the same arguments always produce byte-identical weights and data.
"""

import json
import os
import sys


CHAT_TEMPLATE = "{% for m in messages %}{{ m['content'] }}{% endfor %}{% if add_generation_prompt %}a{% endif %}"


def build_model(out, vocabulary="text"):
    import mlx.core as mx
    from mlx.utils import tree_flatten
    from mlx_lm.models import llama
    from tokenizers import Tokenizer, models, pre_tokenizers

    os.makedirs(out, exist_ok=True)
    letters = ["a"] if vocabulary == "unary" else [chr(c) for c in range(32, 127)]
    chars = ["<pad>", "<s>", "</s>"] + letters
    tokenizer = Tokenizer(models.WordLevel({c: i for i, c in enumerate(chars)}, unk_token="<pad>"))
    tokenizer.pre_tokenizer = pre_tokenizers.Split("", "isolated")
    tokenizer.save(os.path.join(out, "tokenizer.json"))
    with open(os.path.join(out, "tokenizer_config.json"), "w") as handle:
        json.dump({"tokenizer_class": "PreTrainedTokenizerFast", "bos_token": "<s>", "eos_token": "</s>",
                   "pad_token": "<pad>", "model_max_length": 512, "chat_template": CHAT_TEMPLATE}, handle)
    config = {"model_type": "llama", "hidden_size": 32, "num_hidden_layers": 2, "intermediate_size": 64,
              "num_attention_heads": 2, "num_key_value_heads": 2, "rms_norm_eps": 1e-5, "vocab_size": len(chars),
              "max_position_embeddings": 256, "rope_theta": 10000.0, "tie_word_embeddings": True}
    with open(os.path.join(out, "config.json"), "w") as handle:
        json.dump(config, handle)
    mx.random.seed(7)
    model = llama.Model(llama.ModelArgs.from_dict(config))
    mx.eval(model.parameters())
    mx.save_safetensors(os.path.join(out, "model.safetensors"), dict(tree_flatten(model.parameters())))


def build_data(out):
    os.makedirs(out, exist_ok=True)
    words = ["alpha", "beta", "gamma", "delta", "omega"]
    state = 12345
    for name, count in (("train", 24), ("valid", 8)):
        lines = []
        for _ in range(count):
            parts = []
            state = (state * 1103515245 + 12345) & 0x7FFFFFFF
            for _ in range(3 + state % 7):
                state = (state * 1103515245 + 12345) & 0x7FFFFFFF
                parts.append(words[state % len(words)])
            lines.append(json.dumps({"text": " ".join(parts)}))
        with open(os.path.join(out, name + ".jsonl"), "w") as handle:
            handle.write("\n".join(lines) + "\n")


def build_preference_data(out):
    """DPO rows: a prompt with two different answers (deterministic)."""
    os.makedirs(out, exist_ok=True)
    words = ["alpha", "beta", "gamma", "delta", "omega"]
    for name, count in (("train", 12), ("valid", 4)):
        lines = []
        for index in range(count):
            lines.append(json.dumps({
                "prompt": "say %s" % words[index % len(words)],
                "chosen": "%s %s" % (words[index % len(words)], words[(index + 1) % len(words)]),
                "rejected": "%s" % words[(index + 2) % len(words)],
            }))
        with open(os.path.join(out, name + ".jsonl"), "w") as handle:
            handle.write("\n".join(lines) + "\n")


def build_completion_data(out):
    """GRPO rows over the unary vocabulary: every expected answer is the single letter ``a``."""
    os.makedirs(out, exist_ok=True)
    for name, count in (("train", 6), ("valid", 2)):
        lines = [json.dumps({"prompt": "a" * (1 + index % 3), "completion": "a"}) for index in range(count)]
        with open(os.path.join(out, name + ".jsonl"), "w") as handle:
            handle.write("\n".join(lines) + "\n")


if __name__ == "__main__":
    vocabulary = sys.argv[3] if len(sys.argv) > 3 else "text"
    build_model(sys.argv[1], "unary" if vocabulary == "unary" else "text")
    if vocabulary == "unary":
        build_completion_data(sys.argv[2])
    elif vocabulary == "preference":
        build_preference_data(sys.argv[2])
    else:
        build_data(sys.argv[2])
