# Workspace validation

The repository root owns the installed workspace dependencies and shared package graph. CLI validation must work after a root installation without requiring a second install inside `apps/orvlet-cli`.

After the normal ordered build has refreshed package declarations, `pnpm --dir apps/orvlet-cli check` verifies the generated shell-command registry and typechecks the CLI's package and tool workspaces through recursive pnpm. The parent CLI package is explicitly excluded from that selection to prevent calling itself, and an empty selection is an error. This check does not depend on finding a separate Turbo executable in the nested workspace.

Desktop validation covers Main, Host, scheduler, preload, and renderer projects. Building a bundle alone does not establish that unexecuted process entry points have valid imports or complete preload declarations.

Typechecking, build success, offline launch, native credential storage, model inference, tool approvals, and release signing remain separate validation gates. Report the commands actually executed and retain failures alongside any successful replacement command.

## Consolidated validation prerequisites

The integration gate builds the current CLI and desktop preloads before any test that launches or evaluates them. Regression tests use the UI TypeScript configuration and Node module mocks; UI discovery includes both `.test.ts` and `.test.tsx`. This prevents stale build output or omitted JSX fixtures from providing misleading gate evidence. Each phase records its command, log and exit code independently.

Source-test TypeScript configuration paths are absolute so detached fixture helpers started in scratch working directories resolve the same workspace contracts.
