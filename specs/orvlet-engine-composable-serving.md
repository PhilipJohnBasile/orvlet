<!-- SPDX-License-Identifier: Apache-2.0 -->

# Composable native MLX serving (row 3363)

Phase 2 is opt-in after M1 and the fast profile. The existing serving owner retains request
admission, memory leases, prefix publication and accepted-state commit. Contracts are eligible
for serving integration after independent synthetic, real-model and profile-composition checks.

- FWHT uses the pinned MLX orthonormal Walsh–Hadamard transform in O(d log d) over power-of-two
  head dimensions. A future caller can select it instead of a dense matrix only when the
  configured rotation is the corresponding normalized Hadamard basis. It is an exact involution
  in real arithmetic. Floating-point round trips use tolerance, including dimension 128 where
  the normalization coefficient is irrational.
- The AVMP planning contract budgets variable KV by whole token pages and recurrent state by
  fixed sequence slots, with independent capacity checks. Each allocation may have internal
  page rounding. Neither pool may consume the other's reserved bytes. Runtime page-table
  remapping is a later gate. See [AVMP](https://arxiv.org/abs/2605.22416).
- Draft Calibration admits finite temperatures in the inclusive range 0.4 to 0.6, with optional
  explicit clamping. A strict tool-JSON request requires regression evidence before calibration.
  Target sampling settings stay authoritative.
- Traversal Verification reuses the TreeWY topology and validates the root-to-accepted-node
  traversal before publication. Rejection leaves the base state. Only the selected branch
  commits, and unsupported state layouts fail before launch.
- The unified radix SSD cache contract keys by model, tokenizer, execution profile, codec and
  exact token prefix. The serving owner publishes committed prefixes only. A cache record
  requires schema and checksum validation and atomic publication before replay. This phase
  adds metadata for the adapter. It leaves radix I/O and eviction to a later integration.
