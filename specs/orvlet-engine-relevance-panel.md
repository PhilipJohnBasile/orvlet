# Local relevance tasks

Settings → Model library → Relevance lets a user choose an existing local dense BERT
single-logit cross-encoder checkpoint, enter a query and up to 64 complete documents,
and rank those documents on this Mac. The native task contract remains
`specs/hf2000-native-coverage.md`; choosing a folder is not checkpoint acceptance.
The first panel supports that explicit BERT route. It does not substitute a chat or
embedding model, download weights, execute repository code or contact an outside server.

## Ownership and delivery

The page uses the window's local Host services, as the existing Model library does.
The existing settings service alone persists `orvletRerankModel`; absent or empty
means no choice. Existing profiles and all unrelated settings remain unchanged.
Query, documents and results are transient component state and are not saved to a
second database, model cache or history owner. Closing the panel does not resume a
request on restart. The chosen checkpoint survives an ordinary same-profile restart.

The public provider-settings contract exposes `rankOrvletEngineDocuments` and
`cancelOrvletEngineDocumentRanking`. Their runtime-validated requests and results
cross the existing Host service RPC boundary. The Local Host owns only correlation
and cancellation handles for these requests; native request admission, the shared
reranker gate, Host model-turn lease, MLX pool and memory governor remain the
execution owners. Main owns the engine process and supplies its private endpoint
through the existing Host bridge. No endpoint credential reaches the renderer.

For each explicit Rank action, the Host validates the input, registers a fresh
private native request ID, resolves the current owner-loopback endpoint, and sends
the original query and document strings to `/v1/rerank`. It validates the response
model, score semantics, finite values, complete unique indices, original documents,
stable descending order and token accounting before returning results. It also
checks that the engine generation is still current. There is no hidden retry or
fallback. A remote/web Host without this Mac's engine fails closed.

The public correlation ID is scoped to this service instance; a separate private
native ID prevents another window's coincidentally equal correlation ID from
addressing the same native cancellation target. Stop marks the owned request
cancelled, aborts its HTTP response and sends cancellation to that exact captured
engine endpoint using the existing reserved control route. It never starts or
addresses a replacement engine. Cancellation during endpoint resolution prevents
the subsequent inference send. A late response, changed service, closed panel or
cancelled request cannot replace current results. Duplicate active correlation IDs
are refused; completed IDs do not recreate an old run. A service instance permits
at most 16 outstanding correlations; it does not add a waiting queue. Cancellation
transport failures are reported, while the original response remains aborted.

## Input, output and failures

Choose checkpoint uses `IPlatformService.selectDirectory`. The saved selector is
`bert-reranker:/absolute/local/folder`, with no NUL characters and at most 2,048 UTF-8
bytes (with a path of at most 2,000 bytes and no control characters), matching the
native route. The panel names the folder and explains the
supported task; native admission validates its complete configuration, tokenizer,
geometry, task head, weight layout and identities. Invalid or unsupported assets
produce the native actionable refusal, without model substitution or truncation.

Query and documents are nonempty, at most 64 KiB UTF-8 each and at most 1 MiB
combined. Complete strings, including internal newlines and Unicode, are preserved.
The native position limit is authoritative. All input documents appear exactly once
in the response. Raw logits are labeled as relevance scores and are never shown
as probabilities; sigmoid outputs are explicitly labeled as match probabilities.
The displayed model, token count and end-to-end duration describe the completed
request. The UI does not infer GPU/Neural Engine residency from a successful result.

Controls and fields use existing components and semantic typography. Busy state
and an open checkpoint picker
disables changing inputs or checkpoint, with an explicit Stop action. Keyboard users
can operate every input and action. Errors identify how to correct the request;
opening the panel does not submit inference. Returning to another tab cancels this
panel's request and discards its transient inputs and results.
The Model library tab strip wraps inside its content column at narrow widths, so
all seven tabs retain their full pointer and keyboard hit areas without overlap.

## Verification

Verify service admission, exact-string preservation, protocol/model/order/index
refusals, endpoint rotation, private cancellation IDs, cancellation before endpoint
resolution, generation drift and missing engine behavior. Verify rendered request,
Stop and late-result rules and persisted checkpoint selection through the existing
settings schema. Then execute the exact frozen rank-two checkpoint from the real
app: compare logits and pair tokens with the independent reference, exercise Stop,
unload/repeat and same-profile restart, and record actual accelerator, identified
hardware, memory and timing. Source checks, a rendered fixture, native helper
execution and installed-app checkpoint acceptance remain separate gates.
An isolated background fixture can request Chromium's software renderer through
the existing acceptance launcher. This excludes renderer GPU/focus acceptance;
it does not alter the separate native engine's Metal execution. Such runs retain
the launch choice and have bounded startup, diagnostics and owned shutdown waits.
The fixture can instead opt into an ordinary isolated visible launch to distinguish
packaged background-startup failures from task failures. This choice is recorded;
it changes no production startup behavior or user profile. Process output, startup
state and fixture fingerprints accompany a failed launch.
Offline application runs enable the existing Work offline setting, verify Main's
non-loopback refusal and exercise the complete local task without changing renderer
security. An outer Seatbelt sandbox can conflict with Chromium's own sandbox; retain
that failed configuration separately from Work offline and native-helper enforcement.

Example public service request, with the owner selecting the local folder first:

```typescript
await providerSettingsService.rankOrvletEngineDocuments({
  requestId: crypto.randomUUID(),
  model: savedCheckpointSelector,
  query: "What is the capital of Germany?",
  documents: ["Berlin is the capital of Germany.", "Paris is the capital of France."],
});
```
