<!-- SPDX-License-Identifier: Apache-2.0 -->
# Exotic architecture schedule ABI (row 3364)

The 6×6 M10 contract separates eight concerns: validated execution schedule, transactional sequence leaves, coalesced SSD Engram/expert storage, packed projection codecs, family-specific attention/recurrent operators, residual streams/taps/steering, speculative propose/verify/commit, and request policy/model pairing. Shared visit and leaf ownership preserves each family's operator math.

A visit may borrow an owner only after an earlier visit produced it at the declared source pass. The schedule fingerprint binds visit order, reads, mutable leaves, optional LoopCD policy and adaptive transition identity, parent state, depth and commit boundary. Existing fixed schedules retain their key bytes. Transition metadata is inert on fixed graphs: schedule construction and comparison perform no tensor operations or MLX.eval synchronization. It cannot enable an adaptive execution path.

After M1, extract each primitive at two live serving consumers or more. Revert on greedy drift, compiled-graph regression or throughput loss above the council's 2–3% limit. The shared SSD store also needs measured speedup. Inkling's v9 greedy verifier defect gates shared proposer/verify/commit. Raon steering requires golden-logit evidence. Keep CurveTQ trellis in research quarantine and retain the CPU tests. Wisp Q/K/V remain independent projections at every sequence length.
