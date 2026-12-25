# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
#
# Stable-prompt reference for row 2036: runs rec's model (rec_mlx.model, Apache-2.0, github.com/recursive-oss/rec, revision
# 497c9035923e6886fbaa6f9bc557b30eb3857a42) greedily for 64 tokens on 24 prompts, three times (prefill in one piece and in chunks of
# 2 and 3 tokens), and records for every prompt rec's greedy tokens, the top-2 logit gap at each step and whether the three runs agree.
# A free-running engine may then part from rec only at a step where rec's own top-2 gap is small (a near-tie).
# Run with rec's interpreter: <python> make_flint_stable_reference.py <model dir> <out.json>
import json, sys
from pathlib import Path
import mlx.core as mx
import mlx.nn as nn
from mlx_lm.models.cache import KVCache, RotatingKVCache
from tokenizers import Tokenizer
from rec_mlx.model import Model, ModelArgs

directory, out = Path(sys.argv[1]), Path(sys.argv[2])
config = json.loads((directory / "config.json").read_text())
model = Model(ModelArgs.from_dict(config))
nn.quantize(model, class_predicate=lambda p, m: ({"group_size": 64, "bits": 8 if p == "model.embed_tokens" else 4, "mode": "affine"} if hasattr(m, "to_quantized") else False))
weights = {}
for p in sorted(directory.glob("model-*.safetensors")): weights.update(mx.load(str(p)))
model.load_weights(list(model.sanitize(weights).items()), strict=True)
mx.eval(model.parameters())
tok = Tokenizer.from_file(str(directory / "tokenizer.json"))
PROMPTS = [
 "The capital of France is", "def fibonacci(n):\n    \"\"\"Return the n-th Fibonacci number.\"\"\"\n",
 "Explain in one sentence why the sky appears blue during the day.", "1, 1, 2, 3, 5, 8, 13, 21,",
 "Write a haiku about autumn rain.\n", "<|user|>What is 17 times 23?<|assistant|>", "<|user|>Name three prime numbers greater than 100.<|assistant|>",
 "SELECT name, COUNT(*) FROM orders GROUP BY", "import numpy as np\n\ndef softmax(x):\n", "Once upon a time, in a small village by the sea,",
 "<|user|>Reverse the string 'hello world' in Python.<|assistant|>", "The three laws of thermodynamics are:",
 "A: 2+2=4\nB: 3+3=6\nC: 4+4=", "<|user|>Translate 'good morning' into French, Spanish and German.<|assistant|>",
 "#include <stdio.h>\n\nint main(void) {\n", "<|user|>List the days of the week.<|assistant|>", "Monday, Tuesday, Wednesday,",
 "<|user|>What does HTTP stand for?<|assistant|>", "fn main() {\n    let v = vec![1, 2, 3];\n", "<|user|>Is 91 a prime number?<|assistant|>",
 "Roses are red, violets are blue,", "<|user|>Write a regular expression that matches an email address.<|assistant|>",
 "const sum = (a, b) =>", "<|user|>Who wrote Pride and Prejudice?<|assistant|>"]
STEPS = 64
def run(ids, chunk):
    cache = [KVCache() if t == "full_attention" else RotatingKVCache(max_size=config["sliding_window"], keep=0) for t in model.model.layer_types]
    logits = None
    for a in range(0, len(ids), chunk): logits = model(mx.array([ids[a:a + chunk]]), cache=cache)
    seq, gaps = [], []
    for _ in range(STEPS):
        last = logits[0, -1].astype(mx.float32); top = mx.sort(-last)[:2].tolist()
        gaps.append(round(top[1] - top[0], 4)); nxt = int(mx.argmax(last).item()); seq.append(nxt)
        logits = model(mx.array([[nxt]]), cache=cache)
    return seq, gaps
stable, unstable = [], 0
for text in PROMPTS:
    ids = tok.encode(text).ids
    (a, gaps), (b, _), (c, _) = run(ids, 100000), run(ids, 2), run(ids, 3)
    stable.append({"prompt": text, "inputIds": ids, "greedy": a, "gaps": gaps, "recAgreesWithItself": a == b == c})
    unstable += 0 if a == b == c else 1
    print(len(stable), unstable, flush=True)
out.write_text(json.dumps({"steps": STEPS, "prompts": len(PROMPTS), "stable": len(stable), "cases": stable}))
