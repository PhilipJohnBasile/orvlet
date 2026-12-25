# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Elicit-versus-train pre-flight (specs/model-studio-preflight-row2807.md).

Scores the same held-out prompts three ways with one loaded model, greedily and offline: the base model on the bare
prompt, the same model with a canon (instructions plus a few worked examples) in front, and the canon with a
verify-and-repair loop (a regular-expression rule the answer must match; a rejected answer is asked for again with
the reason). Training is not run here: the caller shows its planned cost beside these scores.
"""
import json
import re
import time
from pathlib import Path


def _norm(text):
    first = text.strip().split("\n")[0].strip().lower()
    return re.sub(r"\s+", " ", first).strip(" .!?\"'")


def _correct(output, expected):
    got, want = _norm(output), _norm(expected)
    return bool(want) and (got == want or got.startswith(want))


def _canon_prefix(canon, shots):
    parts = [canon.strip()] if canon.strip() else []
    for shot in shots:
        parts.append(shot["prompt"] + shot["completion"])
    return ("\n".join(parts) + "\n") if parts else ""


def run(config_path, emit):
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    from mlx_lm import generate, load
    from mlx_lm.sample_utils import make_sampler

    model, tokenizer = load(config["modelPath"])
    sampler = make_sampler(temp=0.0)
    rows = config["rows"]
    max_tokens = int(config.get("maxTokens", 24))
    prefix = _canon_prefix(config.get("canon", ""), config.get("fewShot", []))
    pattern = re.compile(config["verifierPattern"]) if config.get("verifierPattern") else None
    repairs = int(config.get("repairs", 2))

    def ask(text):
        return generate(model, tokenizer, prompt=text, max_tokens=max_tokens, sampler=sampler, verbose=False)

    arms = []

    def score(label, produce, verifier=False):
        started = time.monotonic()
        correct, chars, samples, repaired, rejected = 0, 0, [], 0, 0
        for row in rows:
            output, fixes = produce(row["prompt"])
            chars += len(output)
            repaired += fixes
            ok = _correct(output, row["completion"])
            correct += 1 if ok else 0
            if verifier and pattern and not pattern.search(output.strip().split("\n")[0]):
                rejected += 1
            if len(samples) < 3:
                samples.append({"prompt": row["prompt"], "expected": row["completion"], "answer": output.strip().split("\n")[0][:200], "correct": ok})
        arms.append({"id": label, "correct": correct, "total": len(rows), "score": correct / max(1, len(rows)), "seconds": round(time.monotonic() - started, 3),
                     "generatedTokensApprox": chars // 4, "repairs": repaired, "stillRejected": rejected, "samples": samples})

    score("base", lambda prompt: (ask(prompt), 0))
    score("canon", lambda prompt: (ask(prefix + prompt), 0))
    if pattern is not None:
        def repair(prompt):
            output = ask(prefix + prompt)
            fixes = 0
            while fixes < repairs and not pattern.search(output.strip().split("\n")[0]):
                fixes += 1
                output = ask(prefix + prompt + "\n(The previous answer was rejected: it must match the rule %s. Answer again.)\n" % config["verifierPattern"] + prompt)
            return output, fixes

        score("verify-repair", repair, verifier=True)
    emit("preflight", result={"arms": arms, "rows": len(rows), "verifier": config.get("verifierPattern")})
