#!/usr/bin/env python3
"""Writes a tiny random-weight BERT sentence encoder in the folder layout the engine's MLX
sentence-embedding loader admits (config.json, sentence_bert_config.json, modules.json,
1_Pooling/config.json, tokenizer.json, tokenizer_config.json, model.safetensors).

It exists only so lifetime tests can drive the production MLX embedding loader without downloading
a model. The weights are random: the vectors mean nothing and no quality is claimed.

usage: make_tiny_bert_encoder.py <output-folder>
"""
import json
import sys
from pathlib import Path

import numpy as np
from safetensors.numpy import save_file

HIDDEN, HEADS, LAYERS, INTERMEDIATE, POSITIONS, TYPES = 16, 2, 2, 32, 64, 2
SPECIAL = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]"]
WORDS = ["a", "small", "local", "embedding", "fixture", "the", "cat", "sat", "on", "mat", "hello", "world", "memory", "pool"]
VOCAB = SPECIAL + WORDS + [f"##{c}" for c in "abcdefghijklmnopqrstuvwxyz"] + [c for c in "abcdefghijklmnopqrstuvwxyz"]


def main(out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    (out / "1_Pooling").mkdir(exist_ok=True)
    vocab = {token: index for index, token in enumerate(VOCAB)}
    config = {
        "architectures": ["BertModel"], "model_type": "bert", "hidden_size": HIDDEN, "num_attention_heads": HEADS,
        "num_hidden_layers": LAYERS, "intermediate_size": INTERMEDIATE, "max_position_embeddings": POSITIONS,
        "vocab_size": len(VOCAB), "type_vocab_size": TYPES, "pad_token_id": 0, "hidden_act": "gelu",
        "layer_norm_eps": 1e-12, "position_embedding_type": "absolute",
    }
    (out / "config.json").write_text(json.dumps(config, indent=2))
    (out / "sentence_bert_config.json").write_text(json.dumps({"max_seq_length": 32, "do_lower_case": False}))
    (out / "modules.json").write_text(json.dumps([
        {"idx": 0, "name": "0", "path": "", "type": "sentence_transformers.models.Transformer"},
        {"idx": 1, "name": "1", "path": "1_Pooling", "type": "sentence_transformers.models.Pooling"},
    ]))
    (out / "1_Pooling" / "config.json").write_text(json.dumps({
        "word_embedding_dimension": HIDDEN, "pooling_mode_cls_token": False, "pooling_mode_mean_tokens": True,
        "pooling_mode_max_tokens": False, "pooling_mode_mean_sqrt_len_tokens": False,
    }))
    (out / "vocab.txt").write_text("\n".join(VOCAB) + "\n")
    (out / "tokenizer_config.json").write_text(json.dumps({
        "tokenizer_class": "BertTokenizer", "do_lower_case": True, "unk_token": "[UNK]", "sep_token": "[SEP]",
        "pad_token": "[PAD]", "cls_token": "[CLS]", "mask_token": "[MASK]", "model_max_length": 32,
    }))
    (out / "tokenizer.json").write_text(json.dumps({
        "version": "1.0", "truncation": None, "padding": None,
        "added_tokens": [{"id": vocab[t], "content": t, "single_word": False, "lstrip": False, "rstrip": False, "normalized": False, "special": True} for t in SPECIAL],
        "normalizer": {"type": "BertNormalizer", "clean_text": True, "handle_chinese_chars": True, "strip_accents": None, "lowercase": True},
        "pre_tokenizer": {"type": "BertPreTokenizer"},
        "post_processor": {
            "type": "TemplateProcessing", "single": [{"SpecialToken": {"id": "[CLS]", "type_id": 0}}, {"Sequence": {"id": "A", "type_id": 0}}, {"SpecialToken": {"id": "[SEP]", "type_id": 0}}],
            "pair": [{"SpecialToken": {"id": "[CLS]", "type_id": 0}}, {"Sequence": {"id": "A", "type_id": 0}}, {"SpecialToken": {"id": "[SEP]", "type_id": 0}}, {"Sequence": {"id": "B", "type_id": 1}}, {"SpecialToken": {"id": "[SEP]", "type_id": 1}}],
            "special_tokens": {"[CLS]": {"id": "[CLS]", "ids": [vocab["[CLS]"]], "tokens": ["[CLS]"]}, "[SEP]": {"id": "[SEP]", "ids": [vocab["[SEP]"]], "tokens": ["[SEP]"]}},
        },
        "decoder": {"type": "WordPiece", "prefix": "##", "cleanup": True},
        "model": {"type": "WordPiece", "unk_token": "[UNK]", "continuing_subword_prefix": "##", "max_input_chars_per_word": 100, "vocab": vocab},
    }))
    rng = np.random.default_rng(1293)
    def w(*shape): return (rng.standard_normal(shape) * 0.05).astype(np.float32)
    def ones(n): return np.ones(n, dtype=np.float32)
    def zeros(n): return np.zeros(n, dtype=np.float32)
    tensors = {
        "embeddings.word_embeddings.weight": w(len(VOCAB), HIDDEN),
        "embeddings.position_embeddings.weight": w(POSITIONS, HIDDEN),
        "embeddings.token_type_embeddings.weight": w(TYPES, HIDDEN),
        "embeddings.LayerNorm.weight": ones(HIDDEN), "embeddings.LayerNorm.bias": zeros(HIDDEN),
        "pooler.dense.weight": w(HIDDEN, HIDDEN), "pooler.dense.bias": zeros(HIDDEN),
    }
    for layer in range(LAYERS):
        p = f"encoder.layer.{layer}."
        for name in ("query", "key", "value"):
            tensors[f"{p}attention.self.{name}.weight"] = w(HIDDEN, HIDDEN)
            tensors[f"{p}attention.self.{name}.bias"] = zeros(HIDDEN)
        tensors[f"{p}attention.output.dense.weight"] = w(HIDDEN, HIDDEN)
        tensors[f"{p}attention.output.dense.bias"] = zeros(HIDDEN)
        tensors[f"{p}attention.output.LayerNorm.weight"] = ones(HIDDEN)
        tensors[f"{p}attention.output.LayerNorm.bias"] = zeros(HIDDEN)
        tensors[f"{p}intermediate.dense.weight"] = w(INTERMEDIATE, HIDDEN)
        tensors[f"{p}intermediate.dense.bias"] = zeros(INTERMEDIATE)
        tensors[f"{p}output.dense.weight"] = w(HIDDEN, INTERMEDIATE)
        tensors[f"{p}output.dense.bias"] = zeros(HIDDEN)
        tensors[f"{p}output.LayerNorm.weight"] = ones(HIDDEN)
        tensors[f"{p}output.LayerNorm.bias"] = zeros(HIDDEN)
    save_file(tensors, str(out / "model.safetensors"), metadata={"format": "pt"})


if __name__ == "__main__":
    main(Path(sys.argv[1]))
