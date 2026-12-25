# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Standard benchmark scoring for a local model, with or without an adapter (specs/model-studio-benchmark-row2818.md).

Rows keep the benchmark's own published schema (HellaSwag: ctx/endings/label; MMLU: question/choices/answer;
GSM8K: question/answer ending in `#### N`), so a file downloaded from the benchmark's dataset page works unchanged.
Scoring is offline and greedy: multiple choice by next-token or continuation log-likelihood, GSM8K by the last number
of a generated answer. The model is loaded once; the same rows are scored for every model given.
"""
import json
import math
import re
import time
from pathlib import Path

BENCHMARKS = ("hellaswag", "mmlu", "gsm8k")
LETTERS = "ABCD"


def _logprobs(model, ids):
    import mlx.core as mx

    logits = model(mx.array(ids)[None])[0].astype(mx.float32)
    return logits - mx.logsumexp(logits, axis=-1, keepdims=True)


def _continuation_loglik(model, tokenizer, context, continuation):
    import mlx.core as mx

    context_ids = tokenizer.encode(context)
    full = tokenizer.encode(context + continuation)
    cut = len(context_ids)
    while cut > 0 and cut <= len(full) and full[:cut] != context_ids[:cut]:
        cut -= 1
    ids = full
    logp = _logprobs(model, ids[:-1])
    total = 0.0
    for position in range(max(cut, 1), len(ids)):
        total += float(logp[position - 1, ids[position]].item())
    mx.eval(logp)
    return total


def _score_hellaswag(model, tokenizer, rows):
    correct = 0
    for row in rows:
        context = re.sub(r"\[.*?\]", "", row["ctx"]).strip()
        scores = []
        for ending in row["endings"]:
            text = " " + ending.strip()
            scores.append(_continuation_loglik(model, tokenizer, context, text) / max(1, len(text)))
        correct += 1 if scores.index(max(scores)) == int(row["label"]) else 0
    return correct


def _score_mmlu(model, tokenizer, rows):
    letter_ids = [tokenizer.encode(" " + letter)[-1] for letter in LETTERS]
    correct = 0
    for row in rows:
        prompt = "The following is a multiple choice question.\n\n%s\n%s\nAnswer:" % (row["question"].strip(), "\n".join("%s. %s" % (LETTERS[i], c) for i, c in enumerate(row["choices"])))
        logp = _logprobs(model, tokenizer.encode(prompt))
        last = logp[-1]
        picks = [float(last[i].item()) for i in letter_ids]
        correct += 1 if picks.index(max(picks)) == int(row["answer"]) else 0
    return correct


def _last_number(text):
    found = re.findall(r"-?\d[\d,]*\.?\d*", text.replace("$", ""))
    return found[-1].replace(",", "").rstrip(".") if found else None


def _score_gsm8k(model, tokenizer, rows, max_tokens):
    from mlx_lm import generate
    from mlx_lm.sample_utils import make_sampler

    sampler = make_sampler(temp=0.0)
    correct = 0
    for row in rows:
        want = row["answer"].split("####")[-1].strip().replace(",", "")
        out = generate(model, tokenizer, prompt="Question: %s\nAnswer: Let's think step by step." % row["question"].strip(), max_tokens=max_tokens, sampler=sampler, verbose=False)
        got = _last_number(out)
        try:
            ok = got is not None and math.isclose(float(got), float(want))
        except ValueError:
            ok = False
        correct += 1 if ok else 0
    return correct


def run(config_path, emit):
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    name = config["benchmark"]
    if name not in BENCHMARKS:
        raise ValueError("Unknown benchmark %s." % name)
    rows = [json.loads(line) for line in Path(config["rowsPath"]).read_text(encoding="utf-8").splitlines() if line.strip()][: int(config.get("limit", 100))]
    from mlx_lm import load

    results = []
    for target in config["targets"]:
        model, tokenizer = load(config["modelPath"], adapter_path=target.get("adapterDirectory"))
        started = time.monotonic()
        if name == "hellaswag":
            correct = _score_hellaswag(model, tokenizer, rows)
        elif name == "mmlu":
            correct = _score_mmlu(model, tokenizer, rows)
        else:
            correct = _score_gsm8k(model, tokenizer, rows, int(config.get("maxTokens", 160)))
        results.append({"label": target["label"], "correct": correct, "total": len(rows), "accuracy": correct / max(1, len(rows)), "seconds": round(time.monotonic() - started, 3)})
        del model
    emit("benchmark", result={"benchmark": name, "rows": len(rows), "results": results})
