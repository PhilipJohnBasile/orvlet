# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
# Independent CPU float64 reference for the Orvlet Engine `token-classify` task: the original Hugging
# Face `tokenizers` WordPiece encoding and a NumPy forward pass of BertForTokenClassification
# (embeddings, post-LayerNorm encoder with exact erf GELU, per-token linear head, softmax) read
# directly from model.safetensors. Used by tests/privacy-neural-engine-row1493.test.ts.
# Usage: python3 -I reference-token-classify.py <checkpoint folder> <texts.json> <output.json>
import json
import math
import sys

import numpy as np
from safetensors.numpy import load_file
from tokenizers import Tokenizer

folder, texts_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
config = json.load(open(folder + "/config.json"))
weights = {k: v.astype(np.float64) for k, v in load_file(folder + "/model.safetensors").items()}
tokenizer = Tokenizer.from_file(folder + "/tokenizer.json")
labels = [config["id2label"][str(i)] for i in range(len(config["id2label"]))]
eps = config["layer_norm_eps"]
heads = config["num_attention_heads"]
erf = np.vectorize(math.erf)


def norm(x, prefix):
    mean = x.mean(-1, keepdims=True)
    var = ((x - mean) ** 2).mean(-1, keepdims=True)
    return (x - mean) / np.sqrt(var + eps) * weights[prefix + ".weight"] + weights[prefix + ".bias"]


def dense(x, prefix):
    return x @ weights[prefix + ".weight"].T + weights[prefix + ".bias"]


def forward(ids):
    n = len(ids)
    h = weights["bert.embeddings.word_embeddings.weight"][ids]
    h = h + weights["bert.embeddings.position_embeddings.weight"][:n] + weights["bert.embeddings.token_type_embeddings.weight"][0]
    h = norm(h, "bert.embeddings.LayerNorm")
    d = h.shape[-1] // heads
    for layer in range(config["num_hidden_layers"]):
        p = f"bert.encoder.layer.{layer}."
        q = dense(h, p + "attention.self.query").reshape(n, heads, d).transpose(1, 0, 2)
        k = dense(h, p + "attention.self.key").reshape(n, heads, d).transpose(1, 0, 2)
        v = dense(h, p + "attention.self.value").reshape(n, heads, d).transpose(1, 0, 2)
        scores = q @ k.transpose(0, 2, 1) / math.sqrt(d)
        scores = np.exp(scores - scores.max(-1, keepdims=True))
        attention = (scores / scores.sum(-1, keepdims=True)) @ v
        h = norm(dense(attention.transpose(1, 0, 2).reshape(n, -1), p + "attention.output.dense") + h, p + "attention.output.LayerNorm")
        inner = dense(h, p + "intermediate.dense")
        inner = 0.5 * inner * (1 + erf(inner / math.sqrt(2)))
        h = norm(dense(inner, p + "output.dense") + h, p + "output.LayerNorm")
    logits = dense(h, "classifier")
    probabilities = np.exp(logits - logits.max(-1, keepdims=True))
    return probabilities / probabilities.sum(-1, keepdims=True)


cases = []
for text in json.load(open(texts_path)):
    encoding = tokenizer.encode(text)
    probabilities = forward(encoding.ids)
    best = probabilities.argmax(-1)
    cases.append({
        "text": text,
        "ids": encoding.ids,
        "labels": [labels[i] for i in best],
        "probabilities": [float(probabilities[i, j]) for i, j in enumerate(best)],
        # The full distribution, to compare the engine's chosen label's probability exactly.
        "distribution": [[float(x) for x in row] for row in probabilities],
    })
json.dump({"labels": labels, "cases": cases}, open(out_path, "w"), ensure_ascii=False)
