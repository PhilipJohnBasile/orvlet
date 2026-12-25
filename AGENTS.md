# Contributor instructions

Read `specs/standalone-desktop.md` before changing startup, authentication, providers, networking or language. This is an independent local-first desktop workbench, not a hosted-service client. Never fabricate authentication or entitlements. Preserve copyrights, licenses, tool approvals and all local user data.

Write new UI, errors, documentation and comments in English. English is the only shipped interface language; normalize legacy language preferences without resetting other user data. Do not claim that historical untranslated content has been translated without auditing it.

Update the relevant specification before behavioral changes. Follow `.agents/skills/architecture-governance/SKILL.md`, `DESIGN.md` and `CONTEXT.md`. Use public package interfaces, runtime-validated protocols and the checked-out manifests/toolchain as authority.

Main owns native windows/processes, not task/session state. Each window's Local Host owns its local workspaces. Agent communication uses stdio. Keep owner/lease routing, stale-run defenses, tool permissions and runtime CommandInbox admission ordering intact.

Workspace identity is `workspaceIdentity?.trim() || workspacePath`; a path alone is not a remote workspace identity. Propagate remote session IDs and identities through routing, persistence and reconnection. Never merge remote state merely because filesystem paths match.

UI calls services via hooks and platform operations via `IPlatformService`. Do not import repositories or runtime implementations into UI/service contracts, introduce circular dependencies, or add synchronous I/O. Keep state ownership singular and prevent broadcast loops.

Use existing components and semantic typography. Hooks with JSX use `.tsx`. Log through the UI logger or `createServiceLogger(scope)`; do not log credentials or private data. Do not add telemetry, crash upload, vendor catalogs, forced updates or hidden network retries.

Verify with `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check` and targeted behavior tests. Use `node scripts/check-workspace-freshness.mjs` in a full Git checkout. Report exact executed checks separately from unrun real Electron/model/offline tests. Do not equate successful configuration with a working runtime.
