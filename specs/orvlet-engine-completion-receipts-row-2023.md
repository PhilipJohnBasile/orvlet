# Orvlet Engine: prompt logprobs and reply token fingerprints on /v1/completions (row 2023)

## Product rule
Two opt-in, bounded fields on a **non-streamed** `POST /v1/completions` (specs/orvlet-engine-runtime-parity.md,
"Raw completions"):

- `prompt_logprobs: n` (integer 0...20). The answer gains `prompt_logprobs`: one entry per prompt token (the same
  tokenization generation uses, beginning-of-sequence included). The first token has no context, so its entry is
  `null`; each other entry is `{token, logprob, bytes, top_logprobs[n]}`. At most 4096 prompt tokens within the
  loaded context. MLX text models only; a GGUF or vision model refuses with `unavailable_capability`.
- `token_fingerprint: true`. The answer gains `orvlet_token_fingerprint`:
  `{algorithm: "sha256-int32le", sha256, token_count, seed}`: SHA-256 over the reply's token ids, each as four
  little-endian bytes, and the sampling seed actually used. A request without `seed` gets one drawn by the server
  and pinned into the request, so sending the reported seed again reproduces the tokens and the fingerprint.
  Requires ordinary serial raw text generation (no logit bias, banned strings or token healing); otherwise the
  request is refused with `unavailable_capability`, never answered without the receipt.

Both are refused on `stream: true`, outside their bounds, or when mistyped. Without the fields nothing changes.

## State ownership
`CompletionsAPI.applyReceiptOptions` parses and pins the seed. `EngineModelHost.complete` scores the prompt in a
separate exclusive operation (`MLXEngine.scorePromptLogprobs`, `MLXPromptLogprobs`) and attaches
`LocalChatCompletion.promptLogprobs`. The fingerprint reuses the owned token-id capture
(`qualificationTokenIDsRequested`); only the hash leaves the engine, never the ids. `LocalReplyReceipt` holds the
arithmetic and wire shapes.

## Acceptance scenario
Qwen3-0.6B-4bit, temperature 0.9: an unseeded request reports seed S and hash H; a second request with `seed: S`
reports the same H and text; `seed: S+1` reports a different H. `prompt_logprobs` has `usage.prompt_tokens` entries.

## Executed
- `swift test --filter EngineCompletionReceiptsRow2023Tests` (2 unit tests + 1 real-weight test, see receipt).

## Not run / limits
- Fingerprints on GGUF models (the token-id capture exists there; not exercised by this row's proof).
- The seed makes MLX sampling repeatable for one request at a time; concurrent requests share MLX's global
  random state and are not promised identical tokens.
- Streaming responses carry neither field.
