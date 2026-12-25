# Original T5 text tools in Model library

This bounded app-path proposal exposes the existing owner-only `/v1/seq2seq/generate` route in Settings → Model library → Text analysis. It adds no model acceptance or general chat-provider promise. Existing BERT, DistilBERT and ELECTRA controls and their separate checkpoint choice remain available.

## Behavior

The Text analysis surface offers Words and sentences or Generate and transform text. The latter uses an independently saved original T5 checkpoint selected through `IPlatformService.selectDirectory`; it requires `t5-task:` followed by an absolute local folder. Clear choice clears only that setting. Existing settings and user data are preserved. Text, task-mode/name and results are transient drafts, never added to a conversation or persisted as a queue.

The task selector offers Checkpoint default or Original named task. No model-specific task is invented or guessed from the folder name. Named mode lets the user enter the exact task name declared in the checkpoint's original `task_specific_params`. The native owner validates it and resolves the original prefix and generation policy. The UI and Host send raw text unchanged, with the optional exact task name once; they never add, remove or duplicate an original prefix, chat template or generation override. Until an original metadata discovery contract is qualified, the UI does not claim to automatically list the model's declared tasks.

A nonempty text must fit 32 KiB. The named task must fit 128 bytes without controls, and the selected native tokenizer verifies the complete original 512-token window. There is no hidden truncation, provider fallback, automatic download or retry. Run is disabled for invalid drafts. The result shows original decoded text, input/output token counts, EOS or length finish, effective original policy and an optional collapsed token-ID disclosure. Empty visible output is permitted when the original output contains only special tokens.

## Ownership and boundaries

`ModelLibrarySection` uses the local Host services and existing Settings owner to persist `orvletT5TaskModel`; it does not change the BERT choice or chat model. UI imports services through `useServices`, platform through `usePlatform`, and shared runtime schemas through the package public export. No repository/runtime/filesystem import enters UI. A transient hook owns draft run identity and presentation only.

The existing `createOrvletEngineRelevanceOperations` remains the single Host correlation owner. T5 operations are pure adapters over that same correlation map, endpoint validation, engine-generation fence, timeout/abort path and 16-outstanding-request limit. Extracting the existing BERT operation mapping into the shared text-task adapter preserves its behavior and keeps source files bounded. No second map, accepted queue, cache or engine owner is introduced. The existing Provider Settings service proxy exposes the added typed operations through its inherited contract.

The desktop local engine owns admission, GPU arrays, memory leases and cancellation. No-key/native web/remote services fail closed as before. Named/agent API key scopes and LAN entitlements are unchanged. Requests carry only `model`, `text`, and optional `task` to the native route; the correlation UUID stays in the Host and native request-ID header. Native responses are runtime validated for exact model/task, token IDs/counts, effective policy ranges/finiteness and EOS/length semantics before exposure. No credentials or private texts are logged.

## Event order and stale defense

User Run → validate draft → allocate unique UI ID → Host correlation admission → resolve current local owner endpoint → send native ID header/body → validate native response → check engine generation → validate request correlation → publish transient result. Rapid double Run admits once. Stop fences the UI run immediately, aborts Host transport and requests cancellation for the exact native ID. A `false` native acknowledgement is displayed as response stopped with no active request remaining, never as confirmed cancellation. Cancellation failure remains actionable without publishing late output. The hook keeps the stopping state until the cancellation operation settles.

Checkpoint/service changes or leaving the surface cancel the old owner once and invalidate late output before it can unlock or replace a new run. Directory picking retains its own identity and the previous selection; canceled or stale picker results are ignored. A save failure leaves the previous persisted choice intact and remains visible. Inputs and choice are locked during picking, generation and stopping; switching between text tools unmounts the prior transient hook and initiates its exact cancellation.

## Validation and qualification limits

Model-free contract tests cover exact default/named body, preserved raw Unicode/prefix text, unsupported fields and UTF-8 limits, malformed/correlated token-policy results, empty original output, endpoint/generation refusal, shared duplicate/16-request ownership, cancellation truthfulness, and setting clear/preservation. Hook tests cover double Run, late output after Stop, false acknowledgement, cancellation failure, model/Host switch and unmount. UI source checks preserve existing semantic typography/components/platform/service imports and BERT default behavior.

These tests qualify only request/response and presentation state. Integrated typecheck/lint/architecture/freshness, the actual original 20-case owner route, ordinary native folder picker, installed app generation/Stop/offline/restart persistence, scientific task quality and Metal attribution remain separate owner gates. No new acceptance or all-model support is claimed.
