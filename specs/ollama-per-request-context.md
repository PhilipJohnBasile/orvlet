# Ollama per-request context length

## Behavior

A user may set an optional context length for an Ollama model. When set on a provider made from
Ollama's provider template or a local-network provider using Ollama's default port, 11434, Orvlet
sends that value as `options.num_ctx` in each native `POST /api/chat` request for the model. An
unset value preserves the existing OpenAI-compatible `/v1/chat/completions` path. The field is
specific to Ollama and does not reinterpret the provider-neutral `contextWindow` model metadata.

The configured request length also bounds the model's effective context budget used by prompt
construction: when both values exist, Orvlet uses the smaller of the model's known window and the
Ollama request length. This prevents Orvlet from composing a prompt that its explicitly configured
serving window cannot hold.

Ollama Cloud is outside this behavior. Ollama documents `num_ctx` on its local native API, while
its OpenAI compatibility API does not expose a context-size field. An endpoint is not identified
as Ollama solely by an Ollama-like hostname or path; the configured template identity or local
default port is required.

## Ownership and transport

- The user's provider model configuration is the sole owner of the optional request-context value.
  It is an ordinary personal model setting and is persisted with the rest of that model's personal
  configuration.
- The CLI adapter receives the provider template identity and resolved model setting when it
  binds the model. It sends the native request through the existing provider fetch chain, retaining
  configured headers, request authentication, cancellation, network policy, redaction, request
  capture, retry policy and status reporting.
- The adapter translates the OpenAI-compatible chat request used by the AI SDK into Ollama's native
  chat shape and translates native single and NDJSON streaming replies back into the AI SDK's
  expected Chat Completions response shape. It preserves supported messages, images, tools,
  structured output, reasoning, output-token limits (`max_tokens`, `max_completion_tokens`, and
  `num_predict`, failing closed on conflicting caps), finish reason and usage. Unsupported semantics
  fail with an actionable provider error; they are never silently removed or retried through another
  protocol.
- Native Ollama chat has automatic tool calling but does not currently document a `tool_choice`
  field. The adapter must reject a forced choice that cannot be represented. `tool_choice: "none"`
  is represented by omitting tool definitions; automatic choice is represented by the native tools
  list.
- A configured value on a local Ollama endpoint with a non-chat API type fails during model binding;
  it cannot silently reduce prompt budgeting while leaving the native request context unset.
- No model is loaded or reconfigured just to save the setting. Clearing it returns the model to the
  existing OpenAI-compatible request path.

## Failure and compatibility

- Invalid values are rejected at the shared model configuration boundary; they must be positive
  safe integers.
- Missing/corrupt native response records and unsupported message/request fields fail as model
  protocol errors with the provider response preserved for the existing diagnostic path.
- Cancellation closes the Ollama response reader and aborts the same request signal.
- Existing model properties without this setting parse and behave unchanged. Clearing a manual
  setting removes only this property and preserves the model's other personal fields.
- A public endpoint, a non-Ollama template, or a request with no configured value uses the existing
  OpenAI-compatible route and never receives `options.num_ctx`.

## Acceptance

1. The model editor shows the setting only for a local provider based on the Ollama template (or a
   user-configured local endpoint on Ollama's default port), stores a positive integer, rejects an
   invalid non-empty value, and clears it without changing other personal model settings.
2. With the setting enabled, a test transport observes a native `POST /api/chat` body containing
   exactly the configured `options.num_ctx`; unset, remote, and non-Ollama requests retain their
   current route.
3. Single replies and Ollama NDJSON streams remain consumable by the existing AI SDK execution,
   preserving text, reasoning, tool calls, finish reason, token usage, request headers and abort.
4. Local Ollama acceptance runs a harmless request on a user-selected already-installed model,
   verifies `options.num_ctx` on the actual `/api/chat` request path, and checks Ollama's serving
   context through its native model-listing APIs. No model pull or model creation is part of
   acceptance.

## Scripted loopback verification

`apps/orvlet-cli/packages/adapters/test/ollama-native-chat-loopback.test.ts` runs the real
`AiSdkModelExecution` over real HTTP against a scripted server on an ephemeral loopback port that
imitates Ollama's native protocol (never the user's Ollama). It shows that Orvlet sends
`options.num_ctx` on the actual `/api/chat` request for single and NDJSON-streamed replies, with the
bearer header and usage mapping, and that an unset value stays on `/v1/chat/completions`. That
covers acceptance items 2 and 3 over a socket, against Orvlet's reading of the protocol.

It does not show that a real Ollama accepts the request or serves that context. The test's `/api/ps`
reply only echoes back the `num_ctx` the scripted server received, so it proves nothing about
Ollama's serving context. Acceptance item 4 is covered by the real-Ollama test below; the manual check
against a user's own Ollama is:

```sh
ollama list                                   # pick an installed model, e.g. qwen3:0.6b
curl -s http://127.0.0.1:11434/api/chat -d '{"model":"qwen3:0.6b","messages":[{"role":"user","content":"Say ok."}],"stream":false,"options":{"num_ctx":6144}}'
curl -s http://127.0.0.1:11434/api/ps         # the model's context_length should read 6144
```

Then configure the same model in Orvlet with a context length of 6144 on a provider made from the
Ollama template, send one message, and check `/api/ps` again.

## Real Ollama verification

`apps/orvlet-cli/packages/adapters/test/ollama-native-chat-real-ollama.test.ts` is opt-in
(`ORVLET_OLLAMA_TEST_BASE_URL`, `ORVLET_OLLAMA_TEST_MODEL`) and is skipped otherwise. It drives the same
`AiSdkModelExecution` binding, using the Ollama template, against a running Ollama with an
already-installed model:
- A prompt of about 3,500 tokens, with a fact at its start, is sent with `num_ctx` 2048 and then 8192.
- After each request, Ollama's `/api/ps` must report exactly that `context_length`.
- At 2048 the prompt must be cut (prompt tokens at most 2048) and the fact lost.
- At 8192 the whole prompt must fit and the model must recall the fact.
- A streamed request must switch the served context back.

The test never pulls or creates a model, and it unloads the model afterwards.

Executed 2026-10-10, against Ollama 0.40.2 on a private loopback server (`127.0.0.1:11499`) whose model
store held only `qwen3:0.6b` (Q4_K_M), downloaded for this run and deleted afterwards. The user's
`~/.ollama` was not used. Ollama's own default context on this Mac was 262,144.

| `num_ctx` sent | `/api/ps` `context_length` | Prompt tokens | Answer |
| --- | --- | --- | --- |
| 2048 | 2048 | 1,026 (Ollama logged "truncating input prompt", 4002 → 1026) | "The number is **1234**." (fact lost) |
| 8192 | 8192 | 4,002 | "The vault code is 4417." |
| 2048, streamed | 2048 | — | "Hello! How can I assist you today?" |

Acceptance item 1 is covered by `packages/ui/test/ollamaNumCtxField-row614.test.tsx` (4/4):
- The field renders only for a local Ollama provider (Ollama template, or a local endpoint on port
  11434) while editing a saved model. It is hidden for Ollama Cloud, other templates, a missing
  provider, and the add-model dialog.
- After a save attempt, it shows the validation message for non-integers, zero, negatives and values
  above the safe-integer range.
- The editor commit stores a valid value and refuses an invalid one.
- Clearing leaves no `ollamaNumCtx` in the saved personal configuration or in the effective model, and
  keeps the other settings.

Not run: the desktop app itself (no Electron run of the editor or of a chat).
