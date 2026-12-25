# Dedicated lightweight text generators

## Goal

Utility text-generation tasks — thread titles, Git commit messages, pull request descriptions, and
voice transcript cleanup — should be able to call lightweight, non-agent model HTTP APIs directly
without starting a full coding-agent runtime, exposing workspace tools, or holding an agent lease.

## Ownership and boundaries

- **Shared schema (`packages/shared/src/text-generators.ts`)**: pure Zod schemas and types for
  configured text generators (`openaiCompatible`, `anthropic`, `orvletEngine`, `ollama`), task-purpose
  bindings (`threadTitle`, `commitMessage`, `prDescription`, `voiceTranscriptCleanup`), secret-reference
  validation, and the live verification prompt (`"Reply with OK."`).
- **Host drivers (`packages/services/src/text-generation/textGeneratorDrivers.ts`)**: direct HTTP
  drivers with `redirect: "error"`, explicit per-request timeouts, zero vendor/telemetry headers, and
  redacted error reporting.
  - `openaiCompatible`: `POST /chat/completions` and `GET /models` with optional `Authorization: Bearer`.
  - `anthropic`: `POST /messages` (`anthropic-version: 2023-06-01`) and paginated `GET /models` with `x-api-key`.
  - `orvletEngine`: local loopback OpenAI-compatible `/v1/chat/completions` and `/v1/models` with optional local bearer token.
  - `ollama`: local `/api/chat` (non-streaming) and `/api/tags` (keyless by default).
- **Host service (`packages/services/src/text-generation/textGeneratorService.ts`)**: single runtime
  owner for resolving secret references, enforcing managed policy and offline mode, caching discovered
  model lists keyed on exact config equality, executing `generate` / `generateForPurpose` /
  `tryGenerateForPurpose`, mapping workspace query sources to purpose bindings
  (`resolveTextGeneratorPurposeForQuerySource`), and running the live `testGenerator` check
  (`"Reply with OK."`).
- **Host wiring (`packages/services/src/node.ts`, `orvletAgentService.ts`, `dictationSessionRouter.ts`)**:
  `createTextGeneratorService` is instantiated in the Host service collection reading
  `(await settingService.get()).textGenerators` with `loadAdministratorRequirements()` and
  `offlineMode`. Configured purpose bindings (`threadTitle`, `commitMessage`, `prDescription`,
  `voiceTranscriptCleanup`) intercept matching workspace text generation, Git commit/PR description
  generation, and final dictation transcript cleanup, falling back transparently to the default
  session/workspace model path whenever a purpose is unassigned or disabled.
- **Settings persistence**: stored under `AppSettings.textGenerators`. Configurations store only
  opaque secret references (`op://...`, `cmd://...`, or saved credential references), never plaintext
  API keys. Secret values are never logged or returned in errors.

## Policy and security invariants

- **Managed policy**: before any secret is resolved or any HTTP request is issued,
  `TextGeneratorService` enforces `managed-requirements.json` limits: `allowedProviders`,
  `allowedTextGeneratorProviders`, and `allowedTextGeneratorModels` (`specs/managed-policy.md`).
  An unreadable or invalid policy fails closed.
- **Offline mode**: when `offlineMode` is enabled, non-loopback endpoints are refused before making
  any network call; loopback `orvletEngine` and `ollama` generators stay available locally.
- **No redirects**: every HTTP call uses `redirect: "error"` so credentials can never follow a
  redirect to another origin.
- **No agent capabilities**: text generators never receive tool definitions, workspace file handles,
  or shell execution privileges.

## Settings interface

`packages/ui/src/settings/TextGeneratorSettingsSection.tsx` (rendered inside Settings → Model
providers) allows adding, editing, toggling, and removing lightweight text generators, assigning a
generator and optional model override to each purpose (`threadTitle`, `commitMessage`,
`prDescription`, `voiceTranscriptCleanup`), and verifying a generator live with a **Test** button
that sends `"Reply with OK."` via the Host-registered `ITextGeneratorService`
(`ServiceChannels.TextGenerator`, `useOptionalServices()?.textGeneratorService?.testGenerator`,
falling back to the loopback browser helper only when no Host service is connected in standalone UI
tests) so packaged `file://` Electron renderers resolve secrets, enforce managed policy/offline
mode, and probe local loopback endpoints without opaque-origin browser network blocks.

## Verification

- `packages/services/test/textGenerators.ws2e.test.ts`: mock HTTP drivers (OpenAI-compatible,
  Anthropic, Orvlet Engine, Ollama), redirect refusal, secret-reference resolution without key
  logging, managed-policy provider/model gating, offline-mode loopback enforcement, model caching,
  and `"Reply with OK."` test verification.
- `packages/ui/test/textGeneratorSettings.ws2e.test.tsx`: Settings section rendering, purpose
  selectors, adding/saving a generator, and clicking the live **Test** button.
