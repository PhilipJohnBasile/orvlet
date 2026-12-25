# Secret providers: password-manager references (rows 3128, 3201)

Settings → **Secrets** lets the user keep secrets in their own password manager and give Orvlet only a
reference. Orvlet stores references, never values, and sends nothing to a service Orvlet runs.

## Providers

- **1Password** (label, optional account address passed to `op --account`). Only references and the
  account name are stored (`secretProviders`, `packages/shared/src/secret-providers.ts`, at most 10).
  The values come from the user's own 1Password command-line tool (`op`) on the machine that runs the
  caller; Orvlet does not bundle `op` and never reads 1Password's files.
- **Local command** (label and an executable path). `cmd://<provider-id>/<key>` is resolved by running
  `<command> read <key>` without a shell; stdout (minus one trailing newline) is the secret. This is the
  pluggable provider kind for other secret managers (row 3201): the CLI the user already trusts does the
  lookup, and Orvlet stores only the command path.
- A **reference** is `op://vault/item/field` (optionally with a section) or `cmd://provider/key`.
  Anything that is not exactly one of those shapes is not a reference and is used literally.

## Where a reference works

- **Credential fields**: any value saved in the credential store (provider API keys, web search API
  keys, and the other Host-private secrets) may be an `op://` or `cmd://` reference. The Host
  resolves it when it reads the credential (`createCredentialService`, option
  `resolveSecretReferences`). The Settings window reads the stored text (`loadStored`), never the
  resolved value.
- **Agent secret request cards**: a user may answer an agent's secret request card
  (`specs/agent-secret-requests.md`) with a configured `op://` or `cmd://` reference instead of
  typing plaintext; `delivery: "reference"` resolves the reference at consumption time via
  `secretReferences.ts` without persisting plaintext.
- **Agent environment values**: an external agent's environment entry whose value is an `op://`
  reference is resolved when the agent starts (`acp-external-agent.ts`). A `cmd://` entry is not
  resolved by that adapter yet; it is stored as written, so use `op://` there until the adapter reads
  command providers.

## Resolution & live pre-save verification

`createOnePasswordResolver` (`packages/shared/src/onepassword-resolver-node.ts`) runs
`op --cache=false read --no-newline [--account A] <reference>` for single lookups and pre-save
checks, and batches multi-reference lookups (`needed.length > 1` in `resolveMany`, row 3305) into a
single `op --cache=false inject [--account A] -i <temp-template>` call using a `0600` template file
in a `0700` temporary directory (unconditionally deleted in `finally`) with a per-call random UUID
separator after each `{{ op://... }}` placeholder. Passing `--cache=false` bypasses `op daemon`,
which otherwise hangs on biometric/GUI prompts a background process cannot display, and `op inject`
resolves every uncached reference in the batch with a single Touch ID unlock. If `op inject` fails
(for example, one reference in the batch does not exist in the vault or an older `op` CLI rejects
`inject`), `resolveMany` falls back within the same 45-second batch deadline to sequential-first
then parallel `op --cache=false read --no-newline` so valid sibling references still resolve and
cache cleanly while missing ones remain unset. Surrounding whitespace in non-blank secrets is
preserved verbatim; empty or whitespace-only values are treated as unset.
`createCommandSecretResolver`
(`packages/shared/src/command-secret-resolver-node.ts`) runs `<command> read <key>` for `cmd://`:
both are bounded to 45 seconds, cache in memory until Refresh, and treat a failure as unset.

- **One unlock per batch**: multi-reference `op://` batches run one `op --cache=false inject` template
  first (falling back to first-lookup-alone then parallel `op --cache=false read` if `inject` fails),
  so a locked vault asks the user to unlock once.
- **Cached until Refresh**: resolved values are kept in memory only; Settings → Secrets → **Refresh**
  forgets them and the next use asks the provider again. Nothing is written to disk.
- **Bounded to 45 seconds** for a batch; a lookup that fails, times out or finds an empty value behaves
  as **unset** (the credential reads as absent, the environment variable is omitted). The error text of
  `op` or a command provider is never shown or logged with a value.
- **Pre-save verification (`verifySecretReference`)**:
  - Exposed on `packages/services/src/credential/secretReferences.ts` and through `ICredentialService.verifySecretReference`
    (available to the renderer via `createRendererCredentialService`, strictly pass/fail without
    ever returning or logging the resolved secret plaintext).
  - Checks in order:
    1. **Syntax**: validates `op://vault/item/field` or `cmd://<provider-id>/<key>` (`invalid_syntax`).
    2. **Provider configuration & availability**: verifies that a referenced `cmd://<provider-id>` is
       configured (`provider_not_configured`) and that the provider CLI/executable can be launched
       (`provider_unavailable` on `ENOENT`/`EACCES`).
    3. **Live resolution**: runs a fresh resolution by default (`fresh: true`, bypassing stale
       cached entries; callers such as Settings → Secrets "Check syntax & cache" may pass
       `{ fresh: false }` to respect the in-memory cache until Refresh, while "Verify with provider"
       passes `{ fresh: true }`), distinguishing an empty
       value (`empty_value`) from an unreadable/locked/missing secret (`unresolved`).
  - Returns a strict `SecretReferenceVerificationResult`:
    - `{ ok: true, kind, providerId?, providerLabel?, message }`
    - `{ ok: false, code, kind?, providerId?, providerLabel?, message }`
    No resolved secret bytes or provider stderr/stdout ever appear in the result or logs.

## Settings → Secrets & credential inputs

- Settings → **Secrets** lists configured providers with Remove, an Add form, a full-width **Secret
  reference** input with copyable format examples (`op://vault/item/field` and `cmd://provider/key`),
  a **Refresh** button, and explicit **Check syntax & cache** (`{ fresh: false }`) and **Verify with
  provider** (`{ fresh: true }`) controls backed by `verifySecretReference` that show a clear
  pass/fail diagnostic (including syntax, missing provider, unavailable CLI, empty value, or
  unresolved secret) without ever revealing the secret value.
- Settings credential inputs that accept `op://` or `cmd://` references (such as Model Provider API
  keys and Web Search API keys) surface an inline **Verify reference** control
  (`SecretReferenceVerifyControl`) whenever the user enters a secret reference, allowing live
  pre-save verification before committing the setting.

## Not included

- Built-in integrations for named password managers beyond the command provider; 1Password service
  accounts and Connect servers are used only if the user's own `op` is set up for them. The Bitwarden
  CLI vault route is separate (`specs/bitwarden-vault-row3241.md`); it uses approved-call placeholders,
  not the reference schemes here.

Verification: `packages/shared/test/onepassword-resolver.row3128.test.ts` (shapes, one unlock per
batch, cache and Refresh, timeout, a stand-in `op` on disk), `packages/services/test/secretReferences.row3128.test.ts`,
`packages/shared/test/command-secret-resolver.row3201.test.ts` (provider schema, command lookup, cache,
Refresh, failure, a stand-in command on disk), `packages/services/test/commandSecretReferences.row3201.test.ts`,
`packages/ui/test/secretReferenceVerify.test.ts`, and `tests/fixtures/secret-providers-real-app.row3128.mjs`.

## Editing a provider

Settings allows editing a provider's name and account or executable in its existing row. The kind
and stable provider ID are retained, including when the display name changes. The settings service
owns the write. A failed save leaves the editor open with an inline error and no secret values in logs.
