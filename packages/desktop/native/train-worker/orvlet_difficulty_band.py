# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Difficulty banding scorer (row 2798, specs/difficulty-banding-row2798.md).

Samples k completions per prompt from a local MLX model and runs a verifier command on each. The verifier gets one JSON
object on stdin (id, prompt, completion, expected) and exits 0 for pass. Output rows are {id, attempts, passes, errors}.

  orvlet_difficulty_band.py --model <mlx folder> --rows rows.jsonl --verifier "<command>" --k 4 --out scores.json
"""
import argparse
import json
import shlex
import subprocess
import sys
from pathlib import Path


def run_verifier(command, payload, timeout=10.0):
    """Return "pass", "fail" or "error". No shell; a crash, timeout or missing binary is an error (counted as a fail)."""
    try:
        done = subprocess.run(command, input=json.dumps(payload), capture_output=True, text=True, timeout=timeout, shell=False)
    except (subprocess.TimeoutExpired, OSError):
        return "error"
    return "pass" if done.returncode == 0 else "fail"


def score_rows(rows, generate, verifier_command, k, timeout=10.0, keep_passing=False):
    """generate(prompt, k) -> list of k completion strings. keep_passing adds `passingCompletion` (first pass or None)."""
    scores = []
    for row in rows:
        completions = list(generate(row["prompt"], k))
        passes = errors = 0
        first_pass = None
        for completion in completions:
            outcome = run_verifier(verifier_command, {"id": row["id"], "prompt": row["prompt"], "completion": completion,
                                                      "expected": row.get("expected")}, timeout)
            passes += outcome == "pass"
            if outcome == "pass" and first_pass is None:
                first_pass = completion
            errors += outcome == "error"
        entry = {"id": row["id"], "attempts": len(completions), "passes": passes, "errors": errors}
        if keep_passing:
            entry["passingCompletion"] = first_pass
        scores.append(entry)
    return scores


def band_for_rate(rate, easy_min=0.8, hard_max=0.3):
    if not (0 <= hard_max < easy_min <= 1):
        raise ValueError("thresholds must satisfy 0 <= hard_max < easy_min <= 1")
    return "easy" if rate >= easy_min else "hard" if rate <= hard_max else "medium"


def band_scores(scores, easy_min=0.8, hard_max=0.3):
    """Mirror of the TypeScript banding (difficultyBandingRow2798.ts); attempts == 0 stays unbanded (None)."""
    return {s["id"]: (band_for_rate(s["passes"] / s["attempts"], easy_min, hard_max) if s["attempts"] else None) for s in scores}


def mlx_generator(model_folder, max_tokens=64, temperature=0.8, seed=0):
    import mlx.core as mx
    from mlx_lm import generate, load
    from mlx_lm.sample_utils import make_sampler
    model, tokenizer = load(model_folder)
    sampler = make_sampler(temp=temperature)
    mx.random.seed(seed)

    def generate_k(prompt, k):
        messages = [{"role": "user", "content": prompt}]
        try:
            text = tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=False, enable_thinking=False)
        except TypeError:
            text = tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=False)
        return [generate(model, tokenizer, prompt=text, max_tokens=max_tokens, sampler=sampler) for _ in range(k)]

    return generate_k, model, tokenizer


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--rows", required=True)
    parser.add_argument("--verifier", required=True)
    parser.add_argument("--k", type=int, default=4)
    parser.add_argument("--max-tokens", type=int, default=64)
    parser.add_argument("--temperature", type=float, default=0.8)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    rows = [json.loads(line) for line in Path(args.rows).read_text().splitlines() if line.strip()]
    generate_k, _model, _tokenizer = mlx_generator(args.model, args.max_tokens, args.temperature, args.seed)
    scores = score_rows(rows, generate_k, shlex.split(args.verifier), args.k)
    Path(args.out).write_text(json.dumps(scores, indent=2))
    print(json.dumps({"event": "completed", "rows": len(scores)}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
