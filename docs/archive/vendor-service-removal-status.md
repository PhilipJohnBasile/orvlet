> **Historical — superseded by [Orvlet status](../standalone-status.md) and [specs/vendor-service-removal.md](../../specs/vendor-service-removal.md).**
> Archived 2026-09-25. `tests/vendor-removal-manifest.json` remains the authoritative list of retired paths.

# Vendor-service removal: implemented patch and remaining scope

## Delivery boundary

The original change set removed a scoped set of proprietary implementations and callers. The authoritative list of its retired source paths is `tests/vendor-removal-manifest.json`; tests require those paths to be absent, not replaced with disabled implementations. The manifest is intentionally scoped and does not certify zero vendor traffic: generic OAuth for user-configured MCP servers and user-selected model endpoints remain available.

**Historical patch baseline (2026-09-22):** The source was prepared against the standalone branch snapshot at `3c5fd5dd895958d7743d3eb1236c93e47b08f9a0`. The connected branch at inspection was `1efaa33937921c3795442ab3ac5edeb37c284e17`; the intervening changes were workflow files and an English-migration specification, not application source. The integration reconciled this patch with the English-only candidate without restoring retired code. Original notice texts were retained in that snapshot.

## Implemented removals

The manifest now includes hosted feedback upload/ticket services and their renderer forms. Feedback is an explicit action opening the project issue tracker; diagnostic logs remain local unless the user attaches them manually. The existing Export logs action, redaction and archive bounds are preserved.


- Product CLI login and logout command routes, browser authorization polling, BigModel/Z.ai login adapters, account API-key issuing helpers, and the standalone account-provider runtime implementation have been deleted. Unknown commands fail explicitly rather than falling through into inference.
- The terminal's missing-model state is now named `modelSetupRequired`, not `loginRequired`. The unreferenced hosted login-choice catalog is deleted. This is an internal CLI/TUI type change; consumers of these private workspace packages must rebuild together.
- The browser's product OAuth and hosted conversation-share applications are deleted. The optional self-hosted browser shell and its existing origin/connection security remain. Browser help reads bundled configuration rather than fetching hosted product configuration.
- Hosted quota, subscription-monitoring, usage-reset API implementations, and their service methods are deleted. The usage service exposes only actual local Agent database usage. It does not synthesize unlimited balances, entitlements or subscriptions.
- Quota polling/reset state, reset celebrations, account-plan badges, account status panels, plan upsells and automatic subscription-based model replacement are removed from the affected settings, sidebar, composer, session and subagent/automation editors.
- Unused storefront/detail modules and plan recommendation/quota helpers are deleted. Model choice is supplied by the user and ordinary registry validation; it is not replaced by a product-plan recommendation.
- Hosted conversation publishing is deleted end to end: the share service and its HTTP client, public projection, artifact discovery/source and integrity modules (`packages/services/src/conversation-share/**`), the shared `conversation-share` contract and `ConversationShare` service channel, the desktop host attachment wrapper, the `conversationShareService` renderer accessor and Host registration, the `ConversationBottomDockTransition` share-transition wrapper, the publish/selection/confirmation/success/import UI, the share selection store, the share error and mode-policy helpers, the share i18n catalog entries, the `orvlet://share/import` deep-link channel and its preload/main plumbing, and the desktop-attached-remote conversation-share service. Local conversation reading, timeline rendering, media preview and conversation telemetry are untouched.

  Observed behaviour after removal: `ServiceChannels` has no `ConversationShare` member, `PlatformChannels` has no `ShareImport` member, and `createConversationTelemetryService` was still exported at that point (it had no production consumer and was removed on 2026-09-25; the conversation fact stream behind it, `v4/telemetry/event`, was removed the same day because nothing local consumed it; see the "Conversation telemetry fact stream" section of `specs/vendor-service-removal.md`). Historical prompts that contain the retired `# orvlet-share-context` block are still stripped when rendered by `packages/ui/src/lib/legacyShareContextMarkup.ts`; nothing produces that block any more.

  Not yet removed in this area: the agent-side shared-context import protocol (`packages/shared/src/orvlet-protocol-v4/shared-context-import.ts`, snapshot/delta fields, `apps/orvlet-cli` session-store commit paths and `sharedContextImport` projections). With the publishing service and share-import deep link gone there is no UI or service entry point that can reach them, but the contract fields and SQLite writers still exist. Removing them requires a session-store decision and is tracked separately.


- Hosted idle-time ("off-peak") task dispatch is deleted end to end: the task service, task repo, server client, runtime model helpers, mock gateway and model-selection view under `packages/services/src/session/` and `packages/services/src/model-provider/`; the `OffPeakTask` service channel and the `OffPeakRun`, `OffPeakRunResult` and `OffPeakSchedulerWakeRequest` host channels; the `offPeak/create`, `offPeak/list` and `workspace/updateOffPeakToolPolicy` protocol methods with their zod schemas; the desktop host dispatch runtime and its subscription/retry bookkeeping, the scheduler's off-peak claim/settlement path and the `offpeak-*` scheduler messages; the agent-side `OffPeakCreate`/`OffPeakList` tools, the `OffPeakPort` contract, the off-peak tool policy, the ticket-expiry retry handling in the model runners and the off-peak turn-attribution plumbing in the CLI runtime; and the settings UI (idle tab, task list, edit views, eligibility/notification hooks, telemetry, store) with its 87 i18n keys and 14 test ids.

  Observed behaviour after removal: `ServiceChannels` has no `OffPeakTask` member, `PlatformChannels` has no off-peak host channels, `orvletProtocolMethods` has no off-peak methods, and `pnpm typecheck`, the desktop-agent CLI bundle and the desktop production bundle all build. Local scheduled automations are untouched and still verified by `automationCron`/`automationRepo` and the automations settings surface.

  Deliberately preserved legacy compatibility: persisted task metadata may still carry `off_peak_task_id`/`offPeakTaskId` and the `orvlet-default-group-off-peak` group id, and `isOffPeakTask` still labels those groups for existing task databases. The SQLite table and column definitions are not dropped, so no existing user data is rewritten or deleted; no runtime writes new off-peak records.


- Hosted coding-plan subscription is deleted: the subscription service and its BigModel provider, the plan-availability query modules (`packages/services/src/model-provider/codingPlanProviderAvailability.ts`, `accountProviderTeamPlanRequestKey.ts`) and the storefront UI modules (`useCodingPlanProducts`, `useEnterpriseCodingPlanProducts`, `oauthTeamPricing`). The `CodingPlanSubscription` service channel is gone, and account-linked provider connections no longer claim a plan-available status — with no vendor service to verify against, the honest local answer is "not verified".

  The renderer previously learned the dynamic-workflow gate from that subscription service. It now reads the host-resolved mode from local client configuration (`IClientConfigService.getSnapshot().dynamicWorkflow`), resolved in-process by `resolveDynamicWorkflowClientConfig({ remote: undefined, env: process.env })`. No remote client-config payload is parsed or fetched any more (`parseClientConfigSnapshot` deleted).


- Account-authenticated official MCP is deleted: the shared auth/error contracts (`official-mcp-auth.ts`, `official-mcp-tool-error.ts`), the service credential and issuance-audit modules, the `interaction/requestOfficialMcpAuthHeaders` protocol method with its schemas, the agent-side resolver and trusted-origin registry, the CLI adapter `official-auth.ts` fetch wrapper and its stdio `_meta` injection, the plugin `.mcp.json` official-auth parsing (`mcp-official-auth.ts`), the bootstrap auth port, and the `unavailable` code carried on MCP tool results and display payloads.

  Generic MCP authorization for user-configured servers is untouched: `McpOAuthConfig` (authorization-code and client-credentials flows), the OAuth client provider, credential storage, static `Authorization` headers and the reserved-header checks all remain.

## Preserved boundaries

Generic OAuth for explicitly configured MCP servers remains separate from product authentication. Conditional deletion/concurrency safeguards, SSH/WSL/Docker transports, local WebSocket/stdio IPC, local sessions, tool approvals and custom provider endpoints remain. Provider credentials now use the Host's OS-backed storage port and opaque configuration references, with lossless migration and failure semantics documented in `specs/provider-credentials.md`. Legacy source/recovery records are retained. The CLI MCP credential adapter requires separate secure-store integration and must fail closed for unsupported encrypted formats and unavailable secure writes.

Root service-channel identities and user-owned server functionality are not treated as vendor dependencies solely because they have historical `orvlet` names. Generic tool errors and model request failures still come from their actual runtime results. Removing billing presentation does not authorize tools or weaken approval decisions.

## Current compatibility and release boundary

Product OAuth/account-request authentication, account-provider login services and purchase dialog/webview implementations have since been retired. Their absence is covered by `tests/vendor-removal-manifest.json`, `tests/vendor-removal.test.ts` and `tests/standalone-release.test.ts`.

Some compatibility contracts remain, but they do not provide working product-account authentication or purchases:

| Retained surface | Current behavior |
| --- | --- |
| `providerRuntimeHeadersPort` and `interactionRequestProviderRuntimeHeaders` | The selected model requests its saved provider credential from the owning Host. The request binds its workspace identity, provider/model IDs, credential reference, API type and endpoint; stale or mismatched requests fail. Keyless providers skip this port. It provides no product-account authentication or entitlement. |
| Pre-rename (ZCode) data | Not read. `.zcode` roots, `ZCode*` profiles, `ZCODE_*` variables, `zcode://` links and the pre-`provider_config.json` `v2/config.json` provider section are ignored; old spellings in current files are rewritten once, with a backup, by the data migration in `specs/orvlet-identity.md`. Retired account literals are still recognised only where they guard stored credentials. |

The runtime protocol is not advertised as generally ZCode-wire-compatible. Session snapshots declare the exact `Orvlet Protocol` name and version `1` (`ORVLET_PROTOCOL_NAME` and `ORVLET_PROTOCOL_VERSION` in `packages/shared/src/orvlet-protocol/index.ts`); v4 framing uses the separate wire version `3` (`ORVLET_PROTOCOL_V4_WIRE_VERSION`). The one-time data migration covers selected saved data; nothing promises that a ZCode client can speak the current wire protocol.

## Verification commands

Use the repository's pinned Node.js 24.14.0 and pnpm 10.33.2. No additional hosted account is needed for these tests.

```sh
pnpm test:vendor-removal
pnpm typecheck
pnpm lint
pnpm architecture:check
pnpm exec tsx --test tests/standalone.test.ts tests/standalone-release.test.ts packages/services/test/*.test.ts
pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
node scripts/build-desktop-agent-cli.mjs
pnpm --dir apps/orvlet-cli --filter @orvlet/tui build
pnpm exec tsc -p apps/orvlet-cli/packages/cli/tsconfig.json --noEmit
pnpm test:vendor-removal:cli
pnpm --filter @orvlet/desktop build:no-runtime-assets
pnpm exec tsc -p packages/desktop/tsconfig.main.json --noEmit
```

`test:vendor-removal:cli` requires the compiled CLI and deliberately fails when the bundle is missing. It executes help and the retired login/logout commands with network entry points blocked and an isolated profile. This is not a packaged graphical first-run test or a complete operating-system network trace.

The loopback model fixture exercises real transport/streaming/tool-call adapter code, but not real model inference. Credential tests use temporary profiles; they do not establish successful end-to-end migration of a real profile. Packaged offline startup, real-model operation, cross-platform installers and end-to-end approval/persistence qualification remain separate requirements. English text-source integration is included; image contents, historical Git commits and translation quality beyond the coverage checks are not certified.
