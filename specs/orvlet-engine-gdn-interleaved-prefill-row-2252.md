# Orvlet Engine: Gated DeltaNet prefill with four interleaved recurrences per lane (row 2252)

Scope: one engine-owned GDN prefill entry (`NativeGDNInterleavedPrefill` in
`Sources/OrvletEngine/NativeGDNInterleavedPrefill.swift`) plus its benchmark/equality test
(`Tests/OrvletEngineTests/NativeGDNInterleavedPrefillRow2252Tests.swift`). The pinned
`gatedDeltaUpdate` in mlx-swift-lm is unchanged and stays the default path everywhere else; this
row only adds an opt-in engine entry that callers reach through an explicit call. Shared GDN
changes are additive only: no MTP iterator, no `NativeAPIGeneration.swift`, no verify/chunked-verify
code is touched.

## Acceptance (row 2252)

> A GDN prefill step over 2048 tokens and 32 heads that interleaves four independent recurrences
> per lane runs at least 1.4x faster than the single-recurrence kernel with a bitwise-equal output
> state.

## Design

- The pinned `gated_delta_step` kernel gives each lane (one simdgroup row of 32 dk lanes, one
  value dim, one `(batch, head)` chain) a strictly serial `T`-step program: Kahan accumulate,
  `simd_sum`, state update, `simd_sum`, next step. Every step waits on the previous step's
  dependent results, so the arithmetic pipeline stalls between dependent operations.
- `orvlet_gdn_interleaved_prefill_v1` keeps four independent chains (`n = 4 * z + r`) per lane and
  interleaves their per-step work in one program: the four Kahan chains, the four `kv` reductions,
  the four state updates and the four `out` reductions run back to back, so one chain's pending
  results are covered by the other chains' instructions.
- Each chain executes exactly the operations of the single-recurrence kernel in the same order —
  the Kahan block keeps the original `#pragma clang fp reassociate(off) contract(off)` region, each
  reduction happens per chain in the same sequence, and the state update keeps the original
  expression forms — so the output state must be bitwise equal to the pinned kernel's.
- `g` and `beta` are computed with the same elementwise chains as the pinned entry (its compiled
  `g` builder was verified bitwise against this unfused chain on the real decode/prefill shapes),
  so both paths feed the kernel identical inputs.

### Admission (strict; anything else falls back to the pinned `gatedDeltaUpdate`)

- multi-token (prefill) step only — a decode step (`T == 1`) stays on the pinned path;
- no padding mask: a masked call is never served by this entry;
- `Dk` a multiple of 32 (the 32-lane dk split), `Hv` a multiple of `Hk` (GQA repeat), `B * Hv` a
  multiple of four (the four-chain groups), `Dv` a multiple of four (the threadgroup's y rows);
- float16/bfloat16 inputs of matching dtype; a carried state must be float32 with the exact
  `[B, Hv, Dv, Dk]` geometry (nil state starts from zeros exactly as the pinned entry does).

## Verification

### Executed

- (pending in this WIP commit — see "Not run")

### Not run

- `swift build --build-tests` and `NativeGDNInterleavedPrefillRow2252Tests` (GPU): not run with
  this change, because the GPU was busy. The test asserts (a) bitwise equality of `y` and `state`
  against the pinned kernel for the row shape and from a carried state, and (b) `single /
  interleaved >= 1.4` on best-of-five timings over 2048 tokens / 32 heads.
- No real-weight run: this row is a kernel-level claim (the row names no model); the acceptance
  test runs the real Metal kernels on the GPU with synthetic inputs of the row's shape.

## Non-goals

- No change to the pinned `gated_delta_step`, to Qwen3.5/Prism/Hadamard model code, or to any
  verify, MTP or speculative-iterator path.
- No masked-kernel variant: callers holding a mask use the pinned entry.
