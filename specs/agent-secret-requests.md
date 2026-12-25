# Agent-initiated secret requests (row 3127, Wave 1E v2)

An agent can ask the user for one or more named secrets in a private card. The model never sees any
entered or resolved secret value: it receives a one-use, project-bound reference that expires after
24 hours, one or more temporary owner-only files (`0600`), or one plain note.

## Status of this change

Built:
- The request store (`packages/services/src/credential/secretRequests.ts`) and shared browser-safe
  contract/validation (`packages/shared/src/secret-request-schema.ts`,
  `packages/shared/src/mcp-bridge-secrets.ts`, `packages/shared/src/pasted-secrets.ts`).
- The in-app `RequestSecret` tool contract (`apps/orvlet-cli/packages/contracts/src/tools/request-secret.ts`)
  and handler (`apps/orvlet-cli/packages/core/src/tool/handlers/request-secret.ts`).
- The private card, rendered by the MCP elicitation form with `presentation: "secretRequest"`
  (`packages/ui/src/mcpElicitation/McpElicitationForm.tsx`,
  `packages/ui/src/mcpElicitation/SecretRequestCardControls.tsx`) and the MCP bridge window card
  (`packages/ui/src/mcp-bridge/McpBridgeSecretRequest.tsx`): masked password inputs with an
  accessible Show/Hide eye toggle for secret fields, visible plain-text inputs for `secret: false`
  fields, an optional clickable sign-in/setup `url` button (`IPlatformService.openExternal`), and a
  mode toggle to answer with a secret-provider reference (`op://...` or `cmd://...`).
- Protocol methods `interaction/storeRequestedSecret` and `interaction/consumeRequestedSecretFile`
  (agent to owning Host), project-bound resolution through `interaction/requestPastedSecret`
  (`projectKey`), and the Host's hourly sweep.
- External agents via `request_secret` in `orvlet mcp serve` (`apps/orvlet-cli/packages/cli/src/mcp-serve/secret-tool.ts`)
  reaching the same store through the bridge method `secrets.request`: Main finds the window that
  owns the project and relays; the window shows the same private card (or handles pasted-value
  handoff directly without a redundant card) and stores the answer through its own Local Host
  service (`ISecretRequestStoreService`, store-only), so user-entered values never cross the bridge
  and Main never stores or inspects them. The store binds every answer to that window's project key
  (`workspaceIdentity?.trim() || workspacePath`).

## Ownership & boundaries

- **Single owner**: each window's Local Host owns its secret request store (`secretRequests.ts`) and
  its secret-provider reference resolver (`secretReferences.ts`). Main owns window routing only and
  never holds secret state.
- **One path**: shared schema validation (`secret-request-schema.ts`) enforces identical bounds,
  field-name hygiene, delivery rules, and URL scheme rules across `RequestSecret`, `request_secret`,
  `secrets.request`, `McpElicitationForm`, `McpBridgeSecretRequest`, and the Host store.
- **External navigation**: the sign-in/setup button opens links only via `IPlatformService.openExternal`
  after canonical URL validation.

## Rules

- **Request**: `{ label, reason }` (at most 80 and 400 characters), plus optional:
  - `delivery: "reference" | "file"` (default `"reference"`).
  - `placeholder` (1–160 characters) for a single-value card.
  - `fields`: 1 to 10 entries of `{ name, label, placeholder?, secret? }`.
    - Each `name` must match `/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u`, must not be `__proto__`,
      `constructor`, or `prototype`, and must be unique within the request.
    - `secret` defaults to `true` (masked password input with accessible Show/Hide eye toggle);
      `secret: false` renders a visible plain-text input (for example an email or username) with no
      eye toggle.
    - **Multi-field delivery rule**: `fields` requires `delivery: "file"`. Requests combining
      `fields` with `delivery: "reference"` (or omitted delivery) are rejected cleanly at every
      validation boundary.
  - `url`: optional sign-in or setup page URL (at most 2,048 characters, no control/format
    characters, no embedded credentials). Strictly limited to `https://` or `http://` loopback
    hosts (`localhost`, `127.0.0.1`, `[::1]`). Any other scheme (`javascript:`, `file:`, `data:`,
    non-loopback `http://`) is rejected.
  - `value`: optional direct handoff of a secret the user already pasted in chat (1–16,384
    characters; cannot be combined with `fields`). Stores the value directly under the requested
    `delivery` (`"reference"` or `"file"`) without displaying a redundant card, and never echoes
    `value` in tool output, notes, errors, or logs.
- **Answer timeout**: a card left unanswered for 10 minutes times out.
- **Reference delivery (`delivery: "reference"`)**:
  - Saving a typed or handed-off value stores `{ projectKey, expiresAt, value }` in the credential
    store as `reqsec:<id>` and returns `{{secret:<id>}}` (the same placeholder the pasted-secret
    vault fills for an approved call and masks in the output).
  - Answering with a secret-provider reference (`op://...` or `cmd://...`) stores only
    `{ projectKey, expiresAt, secretReference }` under `reqsec:<id>` — **zero plaintext is written
    to disk**. When an approved command consumes `{{secret:<id>}}` in `projectKey` before expiry,
    the Host deletes `reqsec:<id>` (one-use) and resolves `secretReference` live via
    `secretReferences.ts`.
  - Every reference works once, only in the project (`workspaceIdentity?.trim() || workspacePath`)
    that asked, and for 24 hours; after use, expiry, or a different project it resolves to nothing
    and the credential is deleted.
- **File delivery (`delivery: "file"`)**:
  - Single-field file delivery writes the value to a new mode-`0600` file inside a private mode-`0700`
    folder (atomic exclusive-create `.partial` write + rename so symlinks are never followed) and
    returns `{ ok: true, delivery: "file", path, expiresAt }`.
  - Multi-field file delivery writes one mode-`0600` file per field (`secret-<id>-<name>`) and
    returns `{ ok: true, delivery: "file", files: Record<string, string>, expiresAt }`. If any
    reference resolution or file write fails, all files written in that batch are removed so no
    partial files remain.
  - When a file-delivery field is answered with a secret-provider reference (`op://...` or
    `cmd://...`), the Host resolves the reference via `secretReferences.ts` before writing the
    mode-`0600` file; if resolution fails, no file is written and a plain note is returned.
  - Each delivered file is removed after the next command that names it (`consumeFile`) or on
    24-hour expiry via the hourly sweep.
- **Plain notes**: declined, cancelled, timed out, and invalid-reference requests return one plain
  sentence each; the agent is told nothing else and never sees a secret value.
- **Never recorded**: entered, pasted, or resolved secret values never enter the transcript,
  session events, logs, hooks, tool outputs, or model requests; the card input, the encrypted
  credential store (for typed `reference` answers), and short-lived mode-`0600` `file` delivery
  files are their only places.
- **Sweep**: every hour (and at start) expired references and delivered files are removed.

## Failure semantics & migration boundary

- Existing single-field `{ label, reason, delivery? }` callers remain fully compatible; optional
  `fields`, `url`, `placeholder`, and `value` fields are additive.
- Existing `reqsec:<id>` records storing `{ projectKey, expiresAt, value }` continue resolving
  alongside new `{ projectKey, expiresAt, secretReference }` records.
- Invalid schemas (duplicate/unsafe field names, multi-field with `reference` delivery, `value`
  with `fields`, non-HTTPS/non-loopback `url`) fail closed before opening a card or writing files.

Verification: `packages/services/test/secretRequests.row3127.test.ts`,
`packages/ui/test/mcpBridgeSecretRequest.row3127.test.ts`,
`packages/ui/test/mcpElicitationForm.test.ts`, `tests/mcp-bridge-secrets-request.row3127.test.ts`,
`apps/orvlet-cli/packages/cli/test/mcp-serve.test.ts`, and the real-app runs
`tests/fixtures/agent-secret-request-real-app.row3127.mjs` and
`tests/fixtures/mcp-bridge-secret-request-real-app.row3127.mjs`. Test hooks:
`ORVLET_SECRET_REQUEST_TTL_MS` and `ORVLET_SECRET_REQUEST_TIMEOUT_MS` shorten the 24-hour lifetime
and the 10-minute answer timeout so a real run can prove expiry and the timeout note.
