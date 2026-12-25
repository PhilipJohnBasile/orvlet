# `llama-swap`, Basalt, and HTTP-Disconnect Upstream Abort (row 3281)

## Goal

Extend Orvlet's local and LAN inference serving stack with:

1. Honest static discovery metadata for **`llama-swap`** (MIT, `https://github.com/mostlygeek/llama-swap`) in the managed-engine comparator catalog (`packages/shared/src/managed-engine-comparators.ts`).
2. An explicit, non-port-guessed **Basalt** (`https://github.com/jesdga95/basalt`) provider template in the bundled provider catalog (`config/provider/orvlet-builtin.json`) for user-operated local or LAN Blackwell hosts.
3. A verified HTTP-disconnect upstream cancellation bridge (`packages/services/src/local-models/streamDisconnectAbort.ts`) that guarantees mid-stream client socket EOF aborts upstream `fetch`/SSE generation and triggers explicit engine-slot cancellation within `<= 500 ms` without leaking slots or listeners.

## Ownership and boundaries

- **Static comparator discovery (`packages/shared/src/managed-engine-comparators.ts`)**: `MANAGED_ENGINE_COMPARATORS` holds read-only discovery metadata only. Listing `llama-swap` never authorizes a download, binary installation, background process, or network check. Its `managedState` remains `"recipe-pending"` until a pinned private lifecycle recipe and real-runtime qualification exist.
- **Bundled provider catalog (`config/provider/orvlet-builtin.json`)**: `basalt` is a user-selectable template with `api.type: "openai-chat-completions"` and **no default `baseUrl`** (omitted). The user must explicitly enter their local or LAN Basalt host URL before connecting.
  - **Zero port-guessing**: `basalt` is never added to `LOCAL_RUNTIME_CANDIDATES` in `packages/services/src/model-provider/providerLocalRuntimeDetection.ts`, and Orvlet never probes LAN hosts or guesses a Basalt port automatically.
  - **Local/LAN template grouping**: `ProviderTemplatePicker.tsx` groups `basalt` under Local providers because its template declares the `local-runtime` icon and serves local/LAN OpenAI-compatible inference without requiring a vendor cloud account.
  - **Display metadata**: `packages/shared/src/model-display-name.ts` maps `basalt` to `"Basalt"` and `llama-swap` to `"llama-swap"`; `packages/ui/src/components/ui/modelBrandCatalog.ts` classifies `basalt` and `llama-swap` as local runtime brand marks.
- **Node HTTP/SSE forwarding (`packages/services/src/local-models/streamDisconnectAbort.ts`)**: Owns the per-stream disconnect `AbortController`, forwarding lease accounting, and idempotent cancellation dispatch for Node callers.
  - **Input -> owner -> state transition**: Incoming HTTP `req`/`res` attaches to `bindHttpDisconnectAbort(...)` -> registers an active slot lease in the bridge tracker -> listens for premature client disconnect (`req` `aborted`, `res` `close` when `!res.writableEnded`, `req.socket` `close` when `!res.writableEnded`) -> immediately calls `controller.abort(reason)`, cancels any active upstream body reader, invokes optional explicit cancellation hooks (`onCancel` for managed backends such as Orvlet Engine `POST /v1/mtplx/cancel/{id}`, `llama-swap`, or `llama-server` slot cancellation), and releases the slot lease exactly once.
  - **Normal completion invariant**: When the response completes normally (`res.writableEnded === true` before `close`), disconnect cancellation does **not** fire; listeners are removed and the slot lease is released cleanly in `finally` / `dispose()`.
  - **Latency bound**: Client socket EOF triggers upstream `AbortSignal` synchronously on the socket/response close event and dispatches explicit backend cancellation callbacks within `<= 500 ms` (target `< 50 ms` on loopback).
  - **Idempotency & leak prevention**: Repeated `aborted`/`close` events on the same stream fire cancellation at most once; `activeSlots` always returns to `0` after disconnect, upstream error, or completion.
- **Production LAN and API-key serving.** The native `LANGateway` owns the downstream socket and forwards chat and messages through the native loopback server. For those requests it assigns a fresh cancellation ID and sends it only through the authenticated internal gateway boundary. When the client hangs up, a downstream write fails, or the key is revoked, the gateway makes one bounded owner-authenticated `POST /v1/mtplx/cancel/{id}` before closing the upstream connection. Requests completing normally do not send cancellation. The native request registry arbitrates cancellation and completion, and the native stream owner waits for decoder cleanup. An already-ended request or failed cancellation request still falls through to native socket cancellation when the upstream connection closes. No external API key or LAN caller can supply the internal ID or access the owner cancellation route through the gateway.

## Failure semantics

- If an explicit backend `onCancel` hook rejects (for example, the upstream engine already closed the request or returned `404`), the bridge logs the error through `createServiceLogger("stream-disconnect-abort")` without crashing the host process and still releases the slot lease and removes event listeners.
- If the upstream `fetch` throws an `AbortError` caused by client disconnect, `forwardSseWithDisconnectAbort` treats it as an expected client cancellation (`outcome: "client-disconnected"`) rather than an unhandled server error.
- If a user creates a Basalt provider from the template without entering a host URL yet, provider validation continues to require a valid `http://` or `https://` `baseUrl` before inference or model discovery runs.

## Network and privacy policy

- Zero startup network calls, zero background probes, and zero LAN port scans.
- `llama-swap` comparator metadata is static in `@orvlet/shared`.
- `basalt` requests go only to the explicit URL the user saved, with no fabricated API key on loopback/LAN hosts.
- Disconnect abort logs include only non-secret correlation identifiers (slot ID, outcome, elapsed ms), never prompts, responses, or credentials.

## Migration boundary

- Bumping `config/provider/orvlet-builtin.json` `revision` from `54` to `55` cleanly refreshes the active built-in catalog copy via `NodeOrvletBuiltinProviderConfigSource` without altering personal providers, credentials, or user settings.

## Verification

- Catalog tests verifying `llama-swap` metadata (MIT, `https://github.com/mostlygeek/llama-swap`, `recipe-pending`, no mutation admission) and `basalt` template (`templateId: "basalt"`, omitted `baseUrl`, never in `LOCAL_RUNTIME_CANDIDATES`, grouped under Local templates).
- Real local loopback HTTP/SSE integration tests proving:
  1. Mid-stream client socket destroy/EOF aborts an upstream streaming HTTP server, triggers the explicit engine cancellation callback, and releases the active slot back to `0` in `< 500 ms`.
  2. Normal full-stream completion delivers all SSE chunks without firing disconnect cancellation and releases the slot cleanly.
- Native integration tests exercise the production API-key gateway and loopback cancellation route over sockets. The opt-in CPU test uses the TinyStories fixture under `ORVLET_ENGINE_TEST_ROW3281_MODEL_HOME` to observe the GGUF decoder go idle and serve a subsequent request.
- Verification gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`, and targeted unit/integration tests.
