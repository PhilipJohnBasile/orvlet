# GGUF draft-model-free speculative decoding (v153 row 1224)

## Scope

The comparison row's early-exit-layer wording is not the current llama.cpp feature contract. The upstream server supports draft-model-free n-gram speculation (`ngram-simple`, `ngram-map-k`, `ngram-mod`, and lookup-cache mode) and model-native MTP (`draft-mtp`). This slice applies only to Orvlet Engine GGUF requests, which run the pinned llama.cpp library in process. It does not change MLX prompt lookup or MLX MTP, and it is independent of a second GGUF draft model (row 1104). No layer of the target is skipped: every emitted token is the target model's own token, computed by its full network.

The user selects one self-speculation strategy for a GGUF model: the load option or preset field `selfSpeculation` (`ngram-simple`, `ngram-map-k` or `ngram-mod`; Settings → Local models → Load options and the preset editor), or target-native MTP through `mtpDepth` (`specs/orvlet-engine-mtp-speculation.md`, "GGUF target-native MTP"). An absent setting keeps today's ordinary one-token generation. A self-speculation strategy, native MTP and an external `draftModel` are mutually exclusive; `selfSpeculation` on an MLX model, with `parallel > 1`, with an MLX-only cache mode or together with `mtpDepth` or `draftModel` fails validation (preset problems and Load). The setting never triggers a network request, download, provider switch or model selection.

## Ownership and event order

The serialized `NativeGGUFModel` call is the one owner of the target `llama_context`, sampler state, and the request's speculative state. The C bridge (`lab_gguf_self_speculation.hpp`, used by `lab_gguf.cpp`) uses the pinned llama.cpp `common_speculative` implementation; it does not create a Swift-side proposal queue or duplicate the n-gram algorithms.

The Swift owner adds `sampling.self_speculative` (`type`, `max_tokens` and the strategy's bounded parameters) to an eligible request. For that request the bridge:

1. Tokenizes and prefills through the existing GGUF path. With MTP, every prefill batch is also handed to the speculative owner so the MTP head sees each prompt position's hidden state.
2. Initializes the configured speculative implementation for this request's target context and begins it with the request's prompt tokens.
3. Samples the first token from the prompt's last row exactly as ordinary generation does.
4. Asks the implementation for candidates from the accepted history and the last sampled token, capped by the remaining output budget and the room left in the context.
5. Decodes `[last token, candidates…]` through the target context in one batch and samples each row in order with the request's own sampler (grammar, penalties, DRY, logit bias, log-probabilities, reasoning control). Row *i* is the target's token after the accepted prefix; while it equals candidate *i*, that candidate is accepted. The first sampled token that differs, or the token after the last candidate, is the target's correction/bonus token. Every token emitted is the one the target sampler chose, in order, so the response is the target's own decode.
6. Removes the rejected candidates' cells from the target context (and the MTP head's context), tells the implementation how many were accepted, and continues from the accepted history.

Only sampled target tokens reach the existing stop, output-limit, parsing, log-probability, cancellation and response callbacks; a candidate that the target did not sample never reaches a callback.

A separate GGUF draft model attached at load (`self_speculative.type = "draft-model"`) proposes through the same verifier; its pairing, request-scoped draft context and tokenizer fallback are specified in `specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md`.

The existing continuous-batching path has a separate shared batch owner and one-token callback contract. A load that combines self-speculation or GGUF MTP with `parallel > 1` fails validation; it never silently drops the requested mode or uses another model. A per-request speculative state is discarded at the end of the request, including on cancellation, and is never reused across sessions.

## Request eligibility and fallback

A request uses ordinary one-token decoding, reports why, and still answers when:

- it is an audio (Qwen3-ASR) turn, a cache-warming prefill, or a context-shift request (positions move during a shift);
- the target context has no room for a candidate, or the remaining output budget is a single token (`no_room`: that round decodes one token).

N-gram strategies propose nothing when the history has no matching n-gram (an empty lookup state); that round decodes one token as ordinary generation does. A proposal the target rejects costs one verification batch and continues with the target's own token. A `draft-mtp` request sent to a GGUF loaded without its MTP layers fails closed in the bridge; the Swift owner never sends one (see the MTP specification for the load fallback).

## Memory, rollback and the kept prompt cache

- Pure attention models remove rejected cells with ordinary partial sequence removal. Recurrent and hybrid models (Qwen3.5/Qwen3-Next gated delta net) need llama.cpp's recurrent-state snapshots: the target context is created with `n_rs_seq` equal to the strategy's candidate limit (at most 8), and the Engine reserves those snapshots (`recurrentStateBytes × n_rs_seq`) with the turn. A rollback that the context cannot perform fails the request instead of continuing with stale state.
- MTP adds the MTP head's own context (its key/value cells for the loaded context and a one-row output buffer); the Engine reserves those cells with the turn.
- N-gram requests on pure attention models keep using the rolling prompt cache (`specs/orvlet-engine-context-shift.md`). The kept context's key includes its recurrent-snapshot count, so a context created for a different rollback depth is never reused. MTP requests do not take or keep a rolling context: the MTP head's cache would not hold the kept prefix.

## Mode and data boundaries

- N-gram modes use only tokens already observed in the current request history. They load no second model and persist no prompt-derived state.
- MTP is enabled only when the selected GGUF target itself contains a compatible native MTP head (`nextn_predict_layers > 0`) accepted by the pinned llama.cpp implementation and the model was loaded with those layers. The target remains the verifier and the source of every emitted token.
- Static and dynamic lookup-cache files are local user data. They require explicit user-selected paths, validation, and visible persistence semantics. No default path may persist prompts or generated tokens. Lookup-cache mode (`ngram-cache`) is not offered; its name is refused like any other unsupported strategy.
- No mode is reported as active from preset parsing alone. Each response reports, in the bridge's usage, the strategy that ran (or why none ran), the verification rounds, proposed and accepted candidates, target decode calls and MTP head calls. The loaded model's status carries the configured strategy, its cumulative acceptance and the latest request's verification counts (`speculativeVerification`). Counts only; no prompt, token ids, credentials or private data in logs.

## Compatibility and failure semantics

- Existing presets that omit the new field retain the current generation path and persisted data unchanged.
- Invalid or unsupported strategy names fail closed: preset validation names the field, and the bridge refuses an unknown `self_speculative.type` with an error that names it.
- Candidate tokens are never published before target verification. Cancellation discards every unverified candidate. Stop handling, output limits, structured/tool response validation, log-probabilities, and stale-run/request-owner defenses retain their existing order.
- Strategies cannot change a request's sampling controls or output contract: sampling runs through the same sampler and rules as ordinary decoding, so no control is ignored.
- Lookup-cache persistence is a separate explicit user action/configuration. Until path selection and private-data semantics exist, cache-backed speculation is unavailable in the UI.

## Numerical parity

Verification decodes several positions in one batch. Metal kernels for a multi-token batch can round differently from the one-token kernels used by ordinary decoding, so a near tie between two tokens can resolve differently. Every emitted token is still the target's own choice from its own logits; the receipts record whether the speculative output was byte-identical to ordinary decoding for each measured prompt rather than assuming it.

## Verification gates

- Focused native tests validate strategy selection and invalid/conflicting configuration without starting a provider or changing user data.
- Cached-GGUF behavior tests compare a deterministic target's ordinary and speculative response, check no unverified candidate reaches callbacks, and exercise cancellation, stop, tool-call, and output-limit handling through the production API.
- Runtime receipts prove no second model was loaded for n-gram or target-native MTP and report proposed versus accepted counts from the real llama.cpp path.
- Same-build, same-target, same-prompt, same-sampling measurements are required before making a speed claim. No model artifact is downloaded for tests. A build/configuration result alone does not qualify GGUF runtime behavior.
