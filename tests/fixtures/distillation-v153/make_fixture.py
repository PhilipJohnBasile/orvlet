# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Writes the procedural multiplication fixture for specs/teacher-distillation-v153.md.

Orvlet-authored, CC0-1.0 data: "What is A times B?" with A in 12..99 and B in 3..9. Every (A, B)
pair appears in exactly one file, so the held-out split shares no prompt with training data.
"""
import json
import random

rng = random.Random(1553)
pairs = [(a, b) for a in range(12, 100) for b in range(3, 10)]
rng.shuffle(pairs)
prompt = "What is {a} times {b}? Reply with only the number."


def write(name, chosen, with_completion=True):
    with open(name, "w", encoding="utf-8") as handle:
        for a, b in chosen:
            row = {"prompt": prompt.format(a=a, b=b)}
            if with_completion:
                row["completion"] = str(a * b)
            handle.write(json.dumps(row) + "\n")


write("train.jsonl", pairs[:240])
write("held-out.jsonl", pairs[240:288])
write("curriculum-prompts.jsonl", pairs[288:448], with_completion=False)
