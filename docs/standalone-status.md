# Orvlet status

Where the standalone Orvlet workbench stands today, what has been verified and how, and what is
still open. The authority is the checked-out code, the [specs](../specs) and commands actually run;
this page summarizes them for the standalone foundation. Ongoing feature status and release
history are recorded in the [specs](../specs) and bundled release notes (`packages/desktop/release-notes/RELEASE-NOTES.md`).

Foundation evidence reviewed 2026-09-26; release and update entries reviewed 2026-12-24.

## Summary

- **Standalone.** The desktop app opens straight into a local workspace. There is no product
  account, subscription, hosted relay, vendor configuration service, telemetry or forced
  update. Missing model configuration opens local provider setup, not a login screen.
  ([specs/standalone-desktop.md](../specs/standalone-desktop.md))
- **Vendor services removed, not redirected.** Account login, billing and quotas, hosted
  conversation publishing, off-peak dispatch, hosted feedback, vendor gateways, the vendor's update
  client, telemetry exporters, device identifiers and remote-workspace CDN delivery are deleted.
  `tests/vendor-removal-manifest.json` lists every retired path and `tests/vendor-removal.test.ts`
  keeps them absent. ([specs/vendor-service-removal.md](../specs/vendor-service-removal.md))
- **Provider-neutral models.** The catalog holds templates only; nothing selects itself. Local
  runtimes (Ollama, LM Studio, llama.cpp, MLX LM, oMLX, Osaurus, Apple Foundation Models, any
  OpenAI-compatible server) work without an API key on this Mac or the local network. Cloud
  templates cover the major hosted APIs with the user's own key.
  ([specs/provider-neutral-models.md](../specs/provider-neutral-models.md))
- **Credentials.** Provider API keys are stored with OS-backed encryption and referenced by opaque
  ids; saving fails closed when OS storage is unavailable.
  ([specs/provider-credentials.md](../specs/provider-credentials.md))
- **Identity.** The rename to Orvlet is complete. Pre-rename paths, profiles, variables and links are
  no longer read; stored values with old spellings are rewritten once, with a backup.
  ([specs/orvlet-identity.md](../specs/orvlet-identity.md))
- **English only.** English is the only shipped interface language; Chinese catalogs are removed and
  legacy locale preferences normalize to English without resetting other data.
  ([specs/english-only.md](../specs/english-only.md))

## Features and evidence

"Unit" means source-level and unit tests in the repository. "Observed" means a run of the real app
recorded in a verification receipt. Anything not listed as observed
has not been accepted in a real packaged app.

| Area | Spec | Evidence |
| --- | --- | --- |
| Local workspace startup, offline | `standalone-desktop.md` | Unit; observed: packaged startup and restart in an isolated profile with external network denied (2026-09-24) |
| Local models and model discovery | `provider-neutral-models.md`, `settings-structure.md` | Unit; observed: llama.cpp detected, models fetched without a key and a task completed (2026-09-25) |
| Apple Foundation Models | [apple-foundation-models.md](apple-foundation-models.md) | Unit and Swift tests; observed on macOS 27 / M5 Max: streaming, guided JSON, tool call, an approved coding task |
| Cloud providers | `provider-credentials.md` | Unit only. Encrypted-key acceptance needs a signed build (the ad-hoc QA build reported OS encryption unavailable) |
| Tool approvals, notifications, Touch ID | `tool-approvals.md` | Unit |
| Command sandbox | `command-sandbox.md` | Unit; macOS Seatbelt enforcement verified on macOS 27; Linux `bwrap` path tested for argument generation only |
| Approval reviewer | `approval-reviewer.md` | Unit |
| Folder trust, project environments, dev servers | `tool-approvals.md`, `project-environments.md` | Unit |
| Worktrees, review pane, GitHub pull requests | `worktrees.md`, `review-and-diff.md`, `github.md` | Unit |
| Language servers for the agent | `lsp.md` | Unit |
| Browser Use | `browser-use.md` | Unit |
| Computer Use (macOS 14+) | `computer-use.md` | Unit and helper protocol tests; native input/capture needs a real session |
| Plugins, suggested sources, MCP, MCP bundles | `plugin-sources.md`, `mcp-bundles.md` | Unit |
| Dynamic workflows, `/workflow`, bundled guide plugin | `dynamic-workflows.md` | Unit; on by default in every build with a Settings switch (decided 2026-09-26); workflow agents follow the parent task's permission mode, independently verified in wave 4 |
| Apple data connectors (Calendar, Reminders, Contacts) | `apple-connectors.md` | In development; helper protocol tests only |
| Remote SSH/Docker workspaces (Linux or macOS hosts) | `vendor-service-removal.md` | Unit; no real connection from a packaged build yet |

## Open items

- **Release qualification** ([specs/orvlet-release-qualification.md](../specs/orvlet-release-qualification.md)):
  releases are signed with a Developer ID and notarized. Still unverified on a released build: encrypted
  cloud-provider sign-in, real cloud inference, startup on a clean Mac and real-profile migration.
  Local previews are ad-hoc signed ([specs/local-macos-preview.md](../specs/local-macos-preview.md))
  and are not a release.
- **Source-comment fluency.** Chinese text is gone and mechanically guarded, but many code comments
  are still machine-translated English. They are being repaired in reviewed batches, highest-value
  modules first; a rewrite must be checked against the code it describes.
- **CLI MCP credentials.** The CLI's generic MCP OAuth credential store is a legacy reader only; new
  writes need a Host-owned OS-backed store to be injected
  ([specs/cli-credential-compatibility.md](../specs/cli-credential-compatibility.md)).
- **Inert leftovers.** The agent-side shared-context import protocol and its session-store writers
  have no remaining entry point; removing them needs a session-store decision. The core
  `AgentExecutionTelemetryPort` interface has no implementation. Vendor-only database columns stay
  as inert history.
- **Packaged remote assets.** Signing of the bundled Linux Node binaries, the package size increase
  and a real remote connection from a packaged build are unverified.

## How to verify

Use the pinned toolchain (Node 26.12.0, pnpm 10.33.2). The local integration gate runs the source
scans, the root, services and UI tests, type, lint and architecture checks, the macOS Swift protocol
tests and the CLI and desktop builds, and records per-check command, log and exit files:

```sh
ORVLET_VALIDATION_DIR=$(mktemp -d) bash scripts/validate-integration.sh
```

It does not run the license check (`node scripts/licenses.mjs check`), the workspace freshness check
(`node scripts/check-workspace-freshness.mjs`), formatting or dead-code checks, or the CLI workspace
package tests (`apps/orvlet-cli/packages/*/test`); run those separately when they apply.

A green gate is source, unit and build evidence only. Report real Electron launch, real-model
inference, packaged offline startup and real-profile migration separately, and never describe an
unrun check as passing (acceptance criterion 8 in
[specs/standalone-desktop.md](../specs/standalone-desktop.md)). Hosted GitHub workflows exist but
run only when started by hand.

## History

Earlier status documents are archived: [English-only migration](archive/english-migration.md),
[vendor-service removal status](archive/vendor-service-removal-status.md) and the
[upstream feature notice](archive/upstream-notice.md). Git history has the rest.
