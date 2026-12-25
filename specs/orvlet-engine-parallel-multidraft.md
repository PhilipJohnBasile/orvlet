# Parallel draft-candidate verification

## Behavior

The existing optional `draftModel` remains one user-selected local MLX text model. For eligible greedy tool and plain-text turns, the Engine uses that loaded drafter to propose two distinct next-token candidates from the current draft logits. It expands each candidate into a draft block of the configured `draftTokens` depth in a two-row MLX batch, then evaluates both candidate blocks in one batched target-model forward. The Engine accepts the longest prefix that exactly matches the target's greedy tokens and emits the target's correction or bonus token after that prefix.

This is a request-local alternative-token branch pipeline, not multiple resident draft models, MTP, or a change to the saved draft selection. The existing `draftTokens` setting remains the maximum continuation depth per branch (1–8). Candidate branch state ends with the request. The collapsed target and draft prompt caches may be retained together through the existing partitioned prompt-reuse owner.

## Ownership and ordering

- `NativeDraftModel` continues to own the one selected draft model, its weight/cache reservation, and cumulative acceptance telemetry.
- `NativeSpeculativeGeneration` owns request eligibility, iterator dispatch, target verification, output ordering, and cancellation boundary. The candidate iterator owns branch selection and cache rewind.
- The iterator works on request-local copies of the target and draft caches. It temporarily batches two branch rows, rewinds both caches to the longest verified prefix, selects the winning row, then collapses each cache back to one row before streaming tokens. If runtime state or cache shape is unsupported, the untouched original caches go to the existing iterator.
- The existing `NativeMLXTurnAdmission` owns the extra candidate-cache and forward-scratch reservation. It must admit that memory before the caches are expanded or any candidate batch is evaluated. If the extra reservation or cache capability check fails, the request uses the existing single-draft iterator.
- Prompt-cache lookup, paired-prefix validation, cache staging, and partition ownership remain with `NativePromptReuse`; only a collapsed single-row cache may be staged.
- A successful parallel request commits both prompt caches under separate retained-memory reservations after the active turn ends. If either reservation fails, both retained entries are cleared. A failed or cancelled request discards both running entries. Parallel admission must not disable same-partition prompt reuse.

## Per-row rotary positions

Every multi-row model call in this path passes the rotary-position (RoPE) offset as a per-row array with one entry per batch row, never as a single scalar. That covers each batched draft step and the batched target verification.

The pinned MLX C++ core (0.31.1, vendored by mlx-swift 0.31.6) has a fast single-step RoPE kernel. It runs when the sequence length is 1, the offset is one scalar, and the input is contiguous. Its dispatch grid has no batch dimension, so it rotates only batch row 0. Every later row keeps an unrotated or stale value. A scalar-offset call with two rows and one position therefore encodes the second candidate at the wrong position. That candidate's draft logits and proposals differ from a one-row run of the same prefix. Output stays correct, because the target checks every token, but acceptance drops. The first round with a depth of 1 also verifies two rows of one position on the target. There, a wrong second row would change the bonus token taken from that row.

An offset array with one entry per row takes the general kernel, which indexes the offset by batch row. Continuous batching already uses this route. The iterator wraps each expanded `KVCacheSimple` layer in a short-lived, per-call view. The view forwards storage, masks, trimming and state to that layer and reports the shared cache offset once per row. Cache ownership, rewind and collapse are unchanged. One-row calls (the prompt, the queued-token feed and the post-acceptance draft feed) keep the scalar offset, because the single-step kernel is correct for one row.

The fix stays in the Engine because the upstream fix (Python MLX 0.32.2) needs a newer pinned core. Patching the vendored Metal dispatch would replace a shared kernel that every MLX model uses. Choosing a different public offset form changes only this path. If the core is upgraded, the per-row offsets remain valid.

Other Engine callers were checked for multi-row, one-position RoPE with a scalar offset. Continuous decode batching passes per-row offsets. System One batching leaves at least two suffix positions per batched forward. Prompt lookup, MTP, self-speculation and the paged lab cache forward one row. The Flux.2 Klein text encoder forwards one padded row.

## Eligibility and fallback

Parallel candidates are used only for tool and plain-text requests at temperature zero that carry no original-text `prediction` (an edit request keeps the paired single-row iterator; `specs/speculative-edits.md`, "Draft-model iterator for edit hunks"), without sampling penalties, DRY, logit controls, structured output, log-probabilities, thinking, or raw completions. Both model caches must be the pinned runtime's trimmable `KVCacheSimple` form, and the prepared target and draft rows must have no model-specific state. Unsupported requests, non-simple caches, stateful models, or an unavailable memory reservation retain the current `SpeculativeTokenIterator` behavior. This path does not widen draft-model load support or bypass existing request admission.

## Verification invariants

- No token reaches the stream or tool parser unless it matches the target's greedy prefix or is the target-sampled correction/bonus token.
- Candidate blocks are generated across the two batch rows; the target evaluates both rows in one vectorized model invocation per round.
- The governor reserves one extra target cache row, one extra draft cache row, and one additional established forward-scratch estimate before candidate cache copies are prepared. A refusal keeps the request on the existing admitted single-row path.
- Rejected suffixes are trimmed from both caches before the winning row is selected. A cache restored from prompt reuse is not merged with a different partition or workspace state.
- Cancellation, stop handling, maximum output length, tool parsing, and malformed/incomplete tool-call rejection keep their existing owners and semantics.
- If the target's best next token is absent from both draft candidates, the Engine emits the target token and continues from that corrected prefix.
- Telemetry counts all proposed candidate tokens and verified target positions, while accepted tokens count only the winning target-matching prefix.

## Validation

A model-backed test loads an already-installed `mlx-community/Qwen3-0.6B-4bit` from the local Hugging Face cache and never downloads. It expands one prefilled cache to two rows with different next tokens, then decodes several one-position steps through the iterator's batched forward. Each row's logits and greedy proposals must match a one-row run of the same prefix. It also checks a raw scalar-offset two-row call, which shows that the pinned core still has the defect. That check becomes a notice rather than a failure once the core is fixed.

Focused deterministic tests compare the parallel iterator's complete token sequence to ordinary greedy target generation across acceptance, first-token rejection, correction, bonus, and output-limit cases. They also inspect the batch dimensions and cache offsets after rewinds. Real-model acceptance must use an already-installed compatible target/draft pair, record their exact identities and Engine revision, compare greedy output with the existing path, and capture candidate/verification counts plus memory admission. No speed claim is made without a cold/warm same-target measurement. Packaged Electron, model-download, or remote-model tests are separate gates.

The real-model greedy parity test requires an exact repeat to reuse its entire paired prompt and a follow-up to reuse a complete shared prefill chunk. Its prompt must exceed the default chunk size; a shorter prompt and a longer follow-up have no shared forward boundary under `fixed-boundary-v4`. Both cached answers must equal their fresh target-only references. The boundary policy and numerical tolerances remain unchanged.
