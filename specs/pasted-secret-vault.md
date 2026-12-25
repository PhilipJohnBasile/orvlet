# Pasted API keys go to the credential store (row 2619)

A user who pastes something that looks like an API key into a message does not hand it to the model. The owning
Host replaces it with a placeholder before the message is recorded or sent; the value is kept in the credential
store and the agent fills it in only when a tool call the user approved needs it.

## Flow

1. **Detect and store (Host).** `sendConversationCommandV4` of the owning Host takes the `sendText` command's text (or the create command's first input) and
   runs `extractPastedSecrets` (`@orvlet/shared/pasted-secrets`): the privacy filter's `secret` detections of at least
   8 characters (token shapes, private keys, `Bearer` credentials, secret-named assignments). Each distinct value is
   saved as `pasted:<id>` in the Host's credential store (`id` = first 16 hex characters of the value's SHA-256, so
   the same key reuses one entry) and replaced in the text by `{{secret:<id>}}`. The recorded transcript, the agent
   and every model request carry only the placeholder. A failure to store never blocks the message: the text is sent
   unchanged only if protection itself throws (it then shows the user's own text as typed).
2. **Never readable by the window.** The renderer's credential service refuses to read `pasted:` keys
   (`createRendererCredentialService`); the agent asks its own Host over the private pipe
   (`interaction/requestPastedSecret`, `{ requestId, id }` → `{ ok, secret }`), answered from `pasted:<id>` for
   ids of exactly 16 hex characters. Values are never logged.
3. **Fill at the approved call (agent).** The approval prompt, hooks, events and the transcript see the placeholder.
   Right before the tool's handler runs (`call-runner-handler.ts`, `fillToolInputSecrets`), each placeholder in the
   input's strings is replaced by its value. The shell (`Bash`) always gets the value, because the approval prompt shows its exact command. Any other tool that sends its input off this Mac (`resolvePrivacyEgress` names a
   destination, as for the privacy filter's tool egress) keeps the placeholder. The tool's output has every filled
   value replaced by its placeholder again (`maskToolOutputSecrets`), so a command that prints the key does not leak it
   into the model's context. An unknown id stays a placeholder.

## Limits

- Detection is the privacy filter's, so a key without a recognizable shape or a secret-named field is not caught.
- A new task's first message (the create command's first input) and follow-ups (`sendText`) are protected; other envelope types (design implementation,
  repair) are not changed.
- Values stay in the credential store until the user deletes them in the OS keychain-backed store; there is no list
  or delete screen for `pasted:` entries in this change.

## Verification

`packages/shared/test/pasted-secrets.row2619.test.ts` (extract, id reuse, fill, mask) and
`tests/fixtures/pasted-secret-vault-real-app.row2619.mjs` (real app: a key in the composer; the approval prompt shows
the placeholder; `key.txt` receives the real value; no model request contained the key).

## Approved-call failure masking

The admitted executor retains the exact resolved-value map until the call finishes. Before any thrown handler error reaches failure hooks, model-facing results, events, logger or existing telemetry, its message, stack, cause and data context are masked back to the original placeholders. Core error type/code, recoverable/retryable flags and cancellation classification remain intact. Calls without resolved secrets retain their existing error object and behavior. Permission admission still sees only placeholders and precedes resolution.

Live tool progress uses the same resolved-value map. The executor masks event payload data before publishing it, including Bash output previews and stdout/stderr tails; event identity, type, clock and timestamp remain with the existing event owner. Successful final-output masking alone does not qualify streamed progress.

## Bash output writer and mid-call approvals (row 3241)

A Bash call that filled a secret also passes a call-private output-mask capability to the execution
adapter. The adapter masks the command's merged stdout/stderr at the existing `BashFileOutput`
writer, before any bytes reach the output file, progress tail, result, whole-output view, hash or
background projection. The mask replaces only that call's exact values with their placeholders,
carries a possible value prefix across chunks and UTF-8 splits, and never writes raw output as a
fallback. New output lives under the versioned `bash-sanitized-v1` namespace with a receipt naming
the exact file and writer generation; the receipt holds no values. Old unmarked output keeps its
existing behavior and is not claimed as retroactively sanitized.

Mid-call network-allowlist and sandbox-retry asks use one call-private display projection built
before the action digest. The broker, event, digest, log and resolution reasons show the placeholder;
the real execution command, exact-host allowlist decisions and persisted `NetworkAccess(<host>)`
rules keep their real bytes and values. Request identity, risk, options policy and approval order
are unchanged.
