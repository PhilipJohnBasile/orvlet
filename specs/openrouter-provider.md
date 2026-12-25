# OpenRouter as a user-configured provider (ledger row 3007)

OpenRouter is one more provider the user sets up: API format `openai-chat-completions`, base URL
`https://openrouter.ai/api/v1`, the user's own key. Orvlet ships no OpenRouter catalog entry or key, sends nothing before
the user's setup, and adds no attribution headers (`HTTP-Referer`, `X-Title`) of its own.

- **Model id.** The user types the id from OpenRouter's model page (`openrouter/fusion`, `sakana/fugu`, a stealth preview
  such as `openrouter/ox-alpha`, or an id with a suffix like `:free`). It reaches the wire as written; Orvlet does not rewrite
  or validate it, so a preview that OpenRouter retires fails with OpenRouter's own message.
- **Reasoning effort.** The user's model option map for OpenRouter is `{"reasoning": {"effort": reasoningLevel}}`
  (OpenRouter's unified `reasoning` object); a routed model that ignores it simply does not use it.
- **Tools.** Function tools with `parameters`, as for any Chat Completions provider.
- **Errors.** OpenRouter's own message is shown for 401, 402 (credits), 404 (no endpoints for the model) and 429, with the
  key never echoed.

## Proof and status
`apps/orvlet-cli/packages/adapters/test/openrouter-routed-models.row3007.test.ts` runs the real model adapter against a
recording transport (no network, no key) for each model id the row names and checks the id, the effort object, the tool
shape, the endpoint, that no extra identifying headers go out, and the four error cases. That proves the wire shape against
a stub only; the ids are examples of the form OpenRouter uses and were not checked against its live catalog, which retires
previews. The row stays **Blocked on owner**: a real chat turn and tool-calling turn per named model needs the owner's
OpenRouter key.
