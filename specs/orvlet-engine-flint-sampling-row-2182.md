# Orvlet Engine: one shared vocabulary sort for top-p and top-k (row 2182)

The pinned `TopPSampler` runs top-p (full `argSort`, cumulative sum, scatter), then min-p, then top-k (a second pass: `argPartition` and scatter),
each over the whole vocabulary. When top-p and at least one of top-k and min-p are set, `NativeSharedSortProcessor` does the three in one
pass: the survivors of top-p and min-p are a prefix of the probability ranking, so top-k is that ranking cut at `k`. It sorts once, builds
the three masks on the sorted order, scatters the kept log-probabilities back once, and `CategoricalSampler` only draws (the processor
is added last, after every constraint, by `NativeSamplingPipeline.completing`, because the library applies its filters after all
processors). Top-p alone, top-k alone, min-p with top-k only, and greedy keep the library path; the counter sampler of batch-invariant
mode is untouched.

Executed (2026-10-26): `NativeSharedSortRow2182Tests`, 4 passed. At a fixed seed the shared form draws the same 150 tokens as the pinned
sampler for five filter mixes (top-p with top-k, with min-p, and all three) on a 4,096-token vocabulary; one `argSort` per token (counted);
filter selection rules; at the real 150,144-token vocabulary one token takes 1.9 ms shared against 2.7 ms pinned (a shared, busy machine).
113 existing sampling, prompt-lookup, draft-tree, structured-output, tool-constraint and DFlash tests pass. The one case the two forms may
break differently is an exact tie in log-probability at the top-k boundary (the pinned `argPartition` keeps either; the sort keeps the
lower rank); the test logits are tie-free. Not run: a full request through the HTTP route with both filters set.
