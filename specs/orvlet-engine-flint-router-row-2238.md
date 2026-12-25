# Orvlet Engine: Flint router top-6 tie-break parity with rec (row 2238)

Gate logits are bfloat16, so exact ties at the sixth/seventh expert are common. The Engine's `NativeFlintSparse.route` uses rec's
rule exactly: sigmoid of the float32 gate scores, plus the expert bias for the choice only, `argpartition` of the negated choice
at position 5, weights taken from the unbiased scores and normalized. Reference: `Tests/scripts/make_flint_router_reference.py`
(rec's interpreter, rec's rule, the real layer-2 gate, 1,000 coarse bf16 inputs; fixture `flint-router-reference.row2238.json`).

Executed (2026-10-26): `NativeFlintRouterRow2238Tests`, 2 passed. Hand-calculated routing with a bias that removes the top expert; on
the real gate, 0 of 1,000 tokens select a different expert set than rec, 61 of them with a tie at the selection boundary.
Not run: other layers, ties with a non-zero published bias (the shipped checkpoint has no bias tensor, so zeros are used).
