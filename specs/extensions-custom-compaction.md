# Extension custom compaction

## Goal

An enabled TypeScript or JavaScript extension may provide a custom summary for a task's context compaction. The core runtime remains the owner of the conversation, compaction operation, history replacement and persistence. This is an extension hook inside the existing compaction flow, not a second session store or a way to skip normal runtime policy.

The public extension API and source-trust rules remain defined by `specs/extensions.md`.

## Registration and lifetime

- An extension registers with `orvlet.registerCompactionProvider(name, handler)` while its factory is loading. Names use the existing extension provider name rules. A second provider registration in one extension fails loading; across extensions, the first admitted provider wins and later providers are recorded as collisions against their extensions.
- Registrations are captured in the task's extension snapshot. Changes to files or settings apply to tasks started afterwards; a running task keeps its snapshot. Only main task runtimes may invoke a custom compactor. Subagents and workflow actors do not receive this capability.
- The extension host invokes the handler in its existing isolated V8 context with a 30-second timeout and a signal aborted by Stop or timeout. A JSON snapshot larger than 16 MiB is not passed to the extension and falls back to model summarization. The context is not a security boundary: enabled extension code has the local process user's rights.

## Input and output

The handler receives a detached, deeply read-only JSON copy of the exact runtime entries selected for the current compaction, and a context containing the workspace path, session ID, compaction trigger and abort signal. It receives no provider credential, tool permission, filesystem port or mutable conversation object. Because extension code already runs with local process rights, this API does not claim to sandbox its filesystem or network access.

The handler returns a non-empty string summary of at most 80,000 characters. The runtime rejects blank, non-string or over-limit results and records the error. A custom summary is passed into the existing compact completion and history replacement path; it does not write session history itself. Extension registrations and their outputs are not stored in a separate persistence layer.

## Ordering and failure

1. The agent process discovers and admits extensions using the source, folder trust, enablement, allowlist and approved-hash rules in `specs/extensions.md`.
2. A normal compaction operation selects and preserves its entries and records its existing start event.
3. If the task has an admitted provider, the runtime calls it once with the selected summary input before issuing the summary-model request.
4. A valid result follows the existing compaction completion and persistence path. An absent provider or a registration, execution, timeout or output-validation failure is recorded and falls back to the existing summary-model request.
5. Stop or an aborted operation cancels the handler and the compaction. Cancellation must not start a fallback model request or commit a summary.

A custom compactor never changes tool registration, offered-tool admission, configured hook order, tool-input revalidation, permission decisions, or extension interception settings. The normal model-summary path remains the fallback.

## Persistence and acceptance

The existing extension settings file remains the only persisted extension-control state for this behavior. Successful custom compaction is persisted only by the existing core compaction timeline and history-replacement code, with `summarySource: "extension"` on its compact boundary; failed or cancelled work does not persist a custom summary.

Acceptance requires tests proving registration and deterministic collision behavior, a real core compaction call to the admitted handler with a detached selected-input snapshot, use of a valid custom summary through normal persistence, fallback for invalid output and extension failure, cancellation without fallback, and unchanged model summarization when no provider is registered. Type checking and architecture checks must confirm the new bootstrap-to-core contract uses the public runtime extension port.
