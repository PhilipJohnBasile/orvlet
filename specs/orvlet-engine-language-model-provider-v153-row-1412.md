# Orvlet Engine Foundation Models provider package

## Goal

Provide a Swift Package product that lets a macOS 27 app use a model already loaded in Orvlet Engine through Apple's `LanguageModelSession` API. The package implements Foundation Models' public `LanguageModel` and `LanguageModelExecutor` protocols and translates their text conversation into the Engine's existing streamed OpenAI-compatible chat API.

The package is a client of the Engine's existing named API-key gateway. It does not link or load Engine inference code, launch Orvlet, start or stop an Engine process, or read Main's private Engine token. The app supplies an endpoint, the exact loaded model id, and a user-created Orvlet Engine key with the `inference` scope.

## Ownership and request path

The calling app owns its `LanguageModel`, API-key acquisition and storage, session lifetime, and decision to make a local request. Foundation Models owns session and transcript state. The executor owns one stateless HTTP request at a time; it has no second conversation cache. Orvlet Main owns the named key and Engine lifecycle; the Engine key gateway validates the named key and forwards to the already loaded model.

```text
calling app's LanguageModelSession
  -> OrvletEngineLanguageModelExecutor (Foundation Models protocol adapter)
  -> POST /v1/chat/completions (loopback named-key gateway, Bearer key)
  -> loaded Orvlet Engine model
  -> SSE text deltas and final usage
  -> LanguageModelExecutorGenerationChannel
```

The gateway's existing `X-Orvlet-Model-Load: never` behavior remains in force. A model not loaded in Orvlet fails; package requests never select, load, replace, or unload a model.

## Public contract

- The root SwiftPM product is `OrvletEngineLanguageModel`; its source target depends only on Foundation Models and Foundation.
- `OrvletEngineLanguageModel` is constructed with a loopback HTTP `/v1` endpoint, a loaded model id, and a user-created named API key. It validates all three before creating an executor configuration.
- HTTP is accepted only for `localhost`, `127.0.0.1`, or `::1`. The path is `/v1` (optional trailing slash), with no URL credentials, query or fragment. The named key must use Orvlet's `orvlet-key-<16 lowercase hex>-<64 lowercase hex>` form. The package does not accept an agent key or Orvlet's private process token.
- **Model selection.** `OrvletEngineLanguageModel.availableModels(endpoint:apiKey:)` lists the Engine's chat models through the gateway's `GET /v1/models` (the key needs the `models:read` scope as well as `inference`). Each entry carries the model id, whether it is loaded now, its format and, for a loaded model, its serving context. Only entries the Engine marks with the `chat` capability are returned, in the Engine's order (the loaded model first). The app chooses one; a model that is not loaded can be listed but not used, because the key never loads a model. The listing uses the same endpoint and key validation, refuses redirects and sends one request with no retry.
- The package declares text generation only. It accepts instruction, user-prompt and assistant-response entries with plain-text segments. It preserves every supported turn in transcript order.
- It streams Engine chat-completion `delta.content` fragments to Foundation Models. It sends the response metadata event first and reports final prompt/completion token usage when the gateway supplies it. Each fragment is sent with a token count of one (the Engine streams about one token per delta); the final usage replaces these estimates with the Engine's exact totals. Foundation Models (observed on macOS 27.0.1) publishes no session snapshot for fragments that count zero tokens, and publishes a fragment once a later fragment or the end of the response arrives, so the caller's stream trails the Engine by about one fragment.
- It maps maximum response tokens and temperature. Sampling modes map to the Engine's `temperature`, `top_k`, `top_p`, and `seed` fields; greedy sampling maps to temperature zero. Reasoning levels, guided schemas, tool calls, structured or attached transcript segments, and transcript entries containing tool or reasoning state fail explicitly rather than being omitted or reinterpreted.
- The executor sends one request with no retry. Cancellation cancels the URL request, which closes the gateway connection; the gateway then cancels the Engine generation as for any client hang-up. The executor ends a cancelled request with Swift cancellation, never a package error. Foundation Models on macOS 27 (observed on 27.0.1) then ends the session's response stream without throwing, so a caller sees its stream finish early rather than a thrown `CancellationError`. The stream must end with the Engine's `[DONE]` marker; non-success HTTP responses, malformed chunks, unsupported finish reasons, and truncated streams throw a package error without including the API key or response body.
- Redirects are rejected so the loopback key cannot be forwarded to another host. The package logs nothing and stores no credentials. The host app remains responsible for securely obtaining, retaining, and revoking the named key.

## Failure and compatibility semantics

- Unavailability is explicit and distinct:
  - No listener at the endpoint (the Engine or its key gateway is not running, or the port changed) is `engineUnavailable`.
  - HTTP 404 from the gateway (the named model is not loaded; keys never load one) is `modelNotLoaded`.
  - Any other non-success status (an invalid, revoked or expired key, or a missing scope) is `httpStatus(status)`.
- The package never attempts another endpoint or credentials, never retries, and has no fallback: it never uses Apple's on-device system model, Private Cloud Compute, or any hosted service in place of Orvlet Engine.
- Requests use the caller's explicitly configured endpoint and loaded model id. They must not follow a redirected endpoint.
- Foundation Models' provider API is introduced for macOS 27. The package manifest declares `.macOS(.v15)` so multi-floor Mac applications can include the package cleanly on macOS 15 and 26, while gating `import FoundationModels` behind `#if canImport(FoundationModels)` and all `LanguageModel` / `LanguageModelExecutor` provider types behind `@available(macOS 27.0, *)`. On macOS 15–26 there is still no fallback model.
- Text only is represented by an empty capabilities set. The package does not advertise tool calling, reasoning, guided generation, image input, or other capabilities.
- The app should configure the stable loopback port in Orvlet's Engine API-key settings, create a named key with `inference` (and `models:read` for the listing) scope, and load a model in Orvlet before constructing the model. The key is shown once by Orvlet and must be stored by the app using its own secure storage.

## Distribution

The repository has no root `Package.swift`, so an app adds the package with a local path dependency (`.package(path: "<Orvlet checkout>/packages/desktop/native/orvlet-engine-language-model")`) and links the `OrvletEngineLanguageModel` product. Publishing the package for URL-based resolution is a separate release decision. The sample app below consumes the package exactly this way.

## Sample app

`packages/desktop/native/orvlet-engine-language-model/Examples/OrvletEngineFMSample` is a separate Swift package with one command-line Mac app, `orvlet-engine-fm-sample`, that depends only on the public `OrvletEngineLanguageModel` product. It reads the API key from the first line of standard input (never from arguments or the environment) and takes the endpoint with `--endpoint`.

- `models` prints the chat models the Engine lists and which one is loaded.
- `respond --model <id|loaded> --prompt <text> [--max-tokens n]` creates a `LanguageModelSession`, streams the response with `streamResponse`, and prints each update and the final usage. `loaded` selects the model the listing marks as loaded.
- `cancel --model <id|loaded> --prompt <text> --after-updates n` cancels the streaming task after `n` updates and reports that the stream ended by cancellation.
- Every result is one JSON line. A failure prints `{"ok":false,"error":{"code":...}}` with `engine_unavailable`, `model_not_loaded`, `http_status`, `no_loaded_model` or `invalid_input`, and exits non-zero. The sample never constructs `SystemLanguageModel` or `PrivateCloudComputeLanguageModel`.

## Verification boundary

The package tests drive a real `LanguageModelSession` through the public provider implementation into a deterministic local HTTP fixture. They cover transcript conversion, option mapping, streamed fragments, usage, key/header handling, loopback validation, model listing, explicit unavailability, cancellation and explicit rejection of unsupported content. This proves protocol adapter behavior and HTTP translation, not live Engine inference.

The live acceptance test `tests/orvlet-engine-language-model-provider-live.test.ts` runs the built sample app against the real `orvlet-engine` binary started with Main's own process starter, a named key created by Main's own key store, and a Qwen3 MLX model already on disk. It selects the loaded model from the listing, streams a response with usage, cancels a long generation and checks that the Engine finishes the cancelled turn and serves the next request, and checks `model_not_loaded` after an unload, `http_status` for a revoked key and `engine_unavailable` after the Engine stops. The streaming run is repeated inside a `sandbox-exec` profile that denies every network connection except loopback, which shows the sample needs no hosted service. It is skipped when the sample app, the Engine binary or the model is absent.
