# Apple Foundation Models provider

On macOS 27 or later with Apple Intelligence enabled, Orvlet offers an optional local provider that
runs Apple's on-device system language model. It needs no account, no API key and no network.

`packages/desktop/native/foundation-models/main.swift` is a small helper, built by
`packages/desktop/scripts/build-foundation-models-bridge.mjs` into
`packages/desktop/resources/foundation-models/`, that serves the model over loopback with an
OpenAI-compatible Chat Completions surface. The provider's configured endpoint is
`http://127.0.0.1:18090/v1`; each Orvlet instance runs its own helper, on 18090 when that port is
free and otherwise on another loopback port that requests to the configured endpoint follow, so
several instances can use the model at once and quitting one never affects another. The desktop main
process supervises it (`packages/desktop/src/main/foundationModelsBridge.ts`), and the provider
catalog offers it as **Apple Foundation Models (on-device)** with a blank API key. Tool calls are
returned to Orvlet rather than executed in the helper, so approvals stay in the Host.

When the helper is absent (no Swift toolchain at build time, older macOS) the provider is simply
unavailable; no placeholder endpoint is invented. Behavior is specified in
[specs/foundation-models-supervision.md](../specs/foundation-models-supervision.md),
[specs/apple-foundation-models-streaming.md](../specs/apple-foundation-models-streaming.md) and the
Apple section of [specs/model-context-compaction.md](../specs/model-context-compaction.md).

## Limits

The on-device model accepts 8,192 tokens in total, while Orvlet's default agent prompt with all tool
schemas is far larger. With Prompt size on Auto, Orvlet sends such a model the Minimal prompt: the
compact instructions plus Read, Edit, Write, Bash and Glob with short descriptions, under 3,000
tokens, leaving room for the conversation and the 2,048-token reply budget. Choosing Compact or Full
in the model settings sends the other tools too. Should a request still be too large, the bridge fits it by reducing tool schemas
(instructions and conversation are never altered), remembers the accepted subset and logs each
reduction; `ORVLET_FM_TOOL_FITTING=0` turns that off and returns the window error instead. The model
has no reasoning capability, can repeat itself on long turns (the client stops such loops) and
rejects string pattern guides, which are dropped and reported. A message may attach up to four
images totalling at most 12 MB, because attachments spend the same window. Small on-device models
may not finish multi-step agent tasks.

## Reference

**Models** (`GET /v1/models`):

| Model id | Backing API | Window | Notes |
|---|---|---|---|
| `apple-foundation-model` | `SystemLanguageModel(useCase: .general)` | 8,192 tokens | Vision, tool calling, guided generation |
| `apple-foundation-model-content-tagging` | `SystemLanguageModel(useCase: .contentTagging)` | 8,192 tokens | Returns tags rather than prose |
| `apple-private-cloud-compute` | `PrivateCloudComputeLanguageModel` | unpublished | Reasoning; disabled in the Orvlet catalog by default; needs an entitled, signed host app |

**Endpoints**: `GET /health`, `GET /v1/models`, `POST /prewarm`, `POST /feedback`,
`POST /v1/chat/completions` (chat, streaming, tools, structured output, images).

**Switches**:

| Switch | Effect |
|---|---|
| `ORVLET_FM_TOOL_FITTING=0` | Return the window error instead of retrying with fewer tool schemas |
| `ORVLET_FM_REQUEST_TIMEOUT_MS` | Per-request ceiling (default 600000); a streamed generation that passes it ends with a `timeout` frame |
| `ORVLET_FM_GUARDRAILS=permissive` | `Guardrails.permissiveContentTransformations` for every on-device model; the default is never widened silently |
| `ORVLET_FM_FEEDBACK=1` | Allow `POST /feedback` to produce a local attachment; without it the call is refused outright |
| `--host`, `--port` | Loopback bind address (default `127.0.0.1:18090`; `--port 0` lets the system choose and the ready line reports it). A port that cannot be bound exits with status 3 |
| `ORVLET_FOUNDATION_MODELS_BRIDGE_PORT` | Desktop app: this instance's helper port instead of 18090 or a free port |
| `ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE=1` | Desktop app: start no helper in this instance (for test instances) |

**Framework coverage** (macOS 27 SDK):

| Capability | Status |
|---|---|
| Chat, streaming, multi-turn transcripts | Implemented |
| Tool calling (returned to the host, never executed in the helper) | Implemented |
| Guided generation: nested objects, arrays with counts, enums, `$ref` dependencies, nullable fields, numeric ranges, free-form objects | Implemented |
| String pattern guides | Retried without them: the model rejects `GenerationGuide.pattern` |
| Vision (OpenAI `image_url`, incl. base64 `data:` URLs and earlier turns) | Implemented |
| Sampling (`temperature`, `top_p`, `top_k`, `seed`), `tool_choice` → tool calling modes | Implemented |
| Usage accounting (`prompt`/`completion`/`cached`/`reasoning` tokens + framework metadata) | Implemented |
| Transcript fidelity (`toolCalls`, `toolOutput`, `reasoning`, attachments) | Implemented |
| Guardrails (`.default` / `.permissiveContentTransformations`) | Implemented as an explicit opt-in |
| Feedback attachments | Implemented as opt-in and local-only; never transmitted |
| Content tagging use case | Implemented |
| Private Cloud Compute | Reported; generation needs an entitled, signed host app |
| Error mapping (all nine `LanguageModelError` payloads, session, system and PCC errors) | Implemented |
| Runtime hardening (disconnect cancellation, request deadline, per-request tool-fit cache) | Implemented |
| Partial JSON streaming for structured output | **Refused — measured.** 17 snapshots produced only 1 prefix-extending JSON string, and keys reorder between snapshots; deltas would corrupt the client's JSON |
| Tool-argument streaming deltas | **Refused — measured.** `appendArguments` exists but `LanguageModelExecutorGenerationChannel` has no public initializer, so a bridge delegating to Apple's model cannot observe fragments |
| File-based LoRA adapters | **Unavailable — measured.** `SystemLanguageModel.Adapter` is `@available(macOS, deprecated: 26.4, obsoleted: 27.0)` |
| Session-property tools (`@SessionProperty`) | Out of scope: they only exist for in-process tools, and this bridge forwards tool calls to the host |
| `logFeedbackAttachment` delivery | Local artifact only; the helper never transmits it |

**Measured limits and behaviour** (M5 Max, macOS 27.0):

- Window: 8,192 tokens total. Orvlet's Full agent prompt is ~31,484 tokens (31 tool schemas
  ≈ 33k characters), so agent turns run with a reduced tool set (observed `31 -> 15 -> 7`), which is
  reported on every response shape and logged per request.
- Degenerate repetition is real and noisy: `banana banana bananabanana ...` (959 characters) and
  17,748 characters of `the sky is blue`. The guard stops those turns at 81 and 243 characters while
  leaving a legitimate 5,464-character answer untouched.
- Prewarm does **not** pay for itself on this hardware: 3 runs each, cold 210-222ms vs warm 240-254ms
  time to first token. It is therefore not called per request; the `/prewarm` endpoint remains.
- Transcript error-handling default **reverts on failure**: a turn that errors leaves the transcript
  unchanged (1 entry before, 1 after a window-overflow failure).
- Guardrails change output for some prompts (measured: differing rewrites of the same review) but not
  deterministically, so no test asserts a particular text; the mode is reported and served.
