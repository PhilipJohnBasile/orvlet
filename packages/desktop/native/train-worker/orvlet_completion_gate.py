# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Dataset-build gate (row 2736, specs/dataset-completion-gate.md).

With prompt masking on, the loss covers only the completion. A row whose masked boundary leaves fewer than
`MIN_COMPLETION_TOKENS` completion tokens (after the context limit cuts the end) teaches nothing and usually means
the prompt/completion boundary is wrong, so the dataset is refused before any training step runs.
"""

MIN_COMPLETION_TOKENS = 10


def completion_counts(cached, max_seq_length):
    """Completion tokens each row keeps: (index, kept - prompt offset), from mlx-lm's cached (tokens, offset) pairs."""
    counts = []
    for index in range(len(cached)):
        tokens, offset = cached[index]
        kept = min(len(tokens), int(max_seq_length))
        counts.append((index, kept - min(int(offset), kept)))
    return counts


def refusal(counts, minimum=MIN_COMPLETION_TOKENS):
    """The refusal message, or None when every row keeps at least `minimum` completion tokens."""
    offenders = [(index, n) for index, n in counts if n < minimum]
    if not offenders:
        return None
    first = offenders[0]
    return ("%d row(s) keep fewer than %d completion tokens after prompt masking (first: row %d keeps %d); "
            "the dataset is refused. Check where each prompt ends, or turn prompt masking off." % (len(offenders), minimum, first[0] + 1, max(first[1], 0)))
