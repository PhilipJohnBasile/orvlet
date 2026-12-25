# Orvlet Engine: unverified-chip fallback for Flint (row 2185)

Flint's fast paths (mixed 8-bit KV on the full layers, banded sliding prefill above 2,048-token chunks, the kernel's causal mode)
were verified on `applegpu_g17s`, the M5 Max the Flint rows were proven on (`NativeFlintChipCheck.verifiedArchitectures`). On any other
`GPU.deviceInfo().architecture` (a two-die M5 Ultra, for example), `MLXEngine.load` runs `NativeFlintModel.verifyChipParity` right after
the model loads: one fixed 640-token prompt through the native paths (bf16 caches, dense masks, explicit mask) and through the fast
paths. If the last-position logits agree (same top token, largest difference within 15 % of the logit scale) the fast paths stay on. If not, the
native paths take over and the load writes one line naming the chip and the difference. If the native path itself gives non-finite
logits the load is refused with `unsupported_chip`, naming the chip. No setting skips the check on an unverified chip.

Executed (2026-10-26): `NativeFlintChipRow2185Tests`, 5 passed: a verified chip skips the check; an unverified chip with agreeing paths
keeps them and restores the borrowed tuning; a damaged fast path (injected) falls back to ordinary caches and dense masks; a model with
NaN weights is refused by chip name; on the real weights the forced check on this chip passes with a relative difference of 0.044.
Not run: a real second GPU architecture (none available), and the load-time call itself with an unverified chip (the hook is one call in
`MLXEngine.load`, exercised here only on a verified chip where it returns at once).
