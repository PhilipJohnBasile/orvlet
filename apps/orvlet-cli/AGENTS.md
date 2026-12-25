# Agent instructions

This is the TypeScript/Node.js Orvlet coding-agent CLI. It supports user-selected model providers on macOS, and runs as the remote workspace agent on Linux hosts reached over SSH (and in Docker containers). Windows is not supported. Follow the [root contributor instructions](../../AGENTS.md); this file adds CLI-specific rules. The root [mise.toml](../../mise.toml) and [package.json](../../package.json) are authoritative for runtime and package-manager versions.

## Working rules

Before changing behavior, update the relevant specification with product rules, state ownership, interfaces and acceptance scenarios. Reuse existing specifications where possible; create missing documents without assuming a fixed versioned design directory. Add tests that prove the stated outcome. Record feature documentation and explain the root cause of a bug near its repair.

Keep the project operable by agents through explicit interfaces and useful, local diagnostics. Design the core loop for sustained complex work rather than stopping after an arbitrary tool-call count. Bound work through context/token limits and compaction, cancellation, permission denial, tool timeouts, output limits and bounded provider retries.

Keep source files below 400 lines by default. Split responsibilities along cohesive interfaces rather than accumulating unrelated work in one file. Use named constants for recurring policy values. Database changes require a documented migration, compatibility and rollback strategy agreed with the module owner. Core workflows must remain keyboard-accessible; mouse interaction is an additional capability.

## Tools and configuration

Design operating-system interactions for macOS and Linux (remote hosts). Standard Node.js CLI packaging remains the default distribution path. New public product environment settings use `ORVLET_`; existing `ORVLET_` spellings remain explicit compatibility inputs where already supported. Do not invent environment variables casually: document their purpose, precedence, failure behavior and tests first. Prefer configuration files, CLI arguments or session settings when those already express the capability.

No feature may require a product account, billing entitlement, vendor configuration service, hosted relay or vendor model gateway. Inference goes to a provider the user selected. A local runtime is not a bundled model unless its actual runtime and weights are shipped and qualified.

## Open-source provenance and sensitive information

Consult [LICENSE](../../LICENSE), [NOTICE.md](../../NOTICE.md) and [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md). Verify the source, license and redistribution permission for code, documentation, prompts and assets. Preserve required copyrights, attribution and modification notices. Removing vendor integrations does not authorize deleting applicable notices.

Documentation, examples, fixtures, logs and commits must not expose real credentials, personal data, internal service addresses, personal working directories or material not authorized for publication. Use fictional examples and placeholders. Check the actual release contents; when shipping Git history, inspect that history too. Removing a current file does not remove it from history.

## Cross-platform behavior

Use standard `path`, `url` and filesystem APIs rather than manually composing separators, absolute prefixes, line endings or temporary paths. Prefer `spawn` and `execFile` argument arrays over shell-string concatenation, POSIX-only syntax, pipelines, redirection and shell builtins.

Account for spaces, escaping and shell differences between macOS and Linux. Filesystem code must handle case sensitivity, permissions, symlinks, executable bits, line endings and path-length limits. Discover terminal capabilities rather than assuming color, TTY, Unicode, interactive input, fixed dimensions or Unix signal behavior. Provide noninteractive and limited-capability fallbacks.

Resolve user, cache, configuration, temporary and project directories through explicit cross-platform policies. Add platform-specific tests for OS interactions and report any platform behavior that was not actually exercised.

## Module boundaries

Modules communicate through explicit, bounded, stable contracts. Each module must be independently understandable, testable and replaceable, with strict exported types, interfaces or runtime schemas. Callers must not depend on another module's internal directory layout, implicit global state or undocumented conventions.

A capability contract describes inputs, outputs, errors, state changes and side effects. Data crossing a process, persistence, network, plugin, tool or model boundary requires runtime validation, not only a TypeScript assertion. Define the contract before wiring a new interaction.

## External I/O

External effects must be observable, approvable, cancellable, auditable and testable. Business logic expresses intent through infrastructure/adapters; it does not directly perform network, filesystem, process, environment, terminal, database, clipboard or service operations.

Outside entrypoints, infrastructure and adapters, do not call raw `fetch`, `http`, `fs`, `child_process` or `process.env`. An I/O contract specifies errors, timeouts, cancellation, retry behavior, idempotency and effect scope.

Central network entrypoints own authorization, proxies, certificates, timeouts, retry/backoff, throttling, logging and error normalization. Filesystem entrypoints own atomic writes, concurrency, temporary files, permissions, path normalization and platform differences. Process entrypoints own sandboxing, approvals, environment, timeouts, cancellation, output limits, streaming and exit-code normalization. Keep queuing, fallback and auditing at those boundaries rather than scattering them through business logic.

## Tool effects and extensions

Each tool declares its input/output schemas, read-only or destructive behavior, concurrency safety, maximum output, timeout, cancellation and permission requirements. Declare effect scope explicitly, such as `none`, `workspace`, `git`, `network` or `system`; permission and sandbox decisions use those declarations rather than guesses at call sites.

State idempotency and recovery policies for effectful tools. Store large outputs as artifacts and return summaries, previews and traceable references instead of flooding model context. MCP servers, plugins and subagents enter through capability declarations, schema validation, namespace isolation and permission checks; they do not gain unrestricted access to internal implementations. User-selected MCP authorization is not a product-account dependency.

## Sessions, interfaces and observability

Sessions, messages, tool calls, permissions, checkpoints, queues and pending work are first-class state with recovery, forks, rollback and concurrent sessions. The TUI owns input, layout and temporary interaction state only. Runtime/session owners retain mode, model, tool, todo, permission and checkpoint state and publish it through explicit interfaces or events. Use `+` for collapsed and `-` for expanded indicators, not `v` or `>`.

Confirmation, selection, input, progress and recovery use stable requests/responses or session events shared by the TUI and protocol clients. A frontend is a presentation/transport adapter, not the owner of the interaction protocol.

Every task carries a propagated `traceId` for the complete top-level session chain, including child sessions, subagents, retries, queues and asynchronous I/O. `sessionId`, `turnId`, `messageId`, `toolCallId`, `spanId` and `parentSpanId` are structured subordinate identifiers. Modules, adapters, providers, I/O and permission checks must not lose, overwrite or invent unrelated trace context. Avoid asynchronous work that cannot be associated with its originating trace.

Use adapters for providers, models, MCP, storage, proxies and certificates; session-core must not hardcode a vendor, transport or deployment environment. Configuration has documented precedence across system, user, project, session, CLI and environment layers; security settings retain their provenance. Support `.agents Protocol` and `AGENTS.md` in discovery and precedence design.

Retain local debugging for model requests, context composition, usage/cost, tool calls, I/O, permissions, retries and queue backlog/discards. Observability does not imply a hosted collector. Never log credentials, tokens, private data or complete user content by default; sensitive diagnostics require an explicit controlled debug path.

## Errors

Design failure paths, ownership, propagation and actionable user messages before happy paths. Let errors reach a layer able to handle them. Do not silently swallow errors, log and continue as success, or prematurely flatten them to strings. Catch errors only for genuine recovery, retry, fallback, context, actionable presentation or at the CLI entry boundary.

Preserve causes and contextual information. Expose relevant waiting, retry, permission, model, tool and I/O state without leaking secrets or raw private content. Core logic does not call `process.exit`, print final terminal errors or choose the exit code; the CLI entrypoint does that. Branch on stable codes, types or structured fields, not translated error text.

Test missing configuration, denied permissions, network and filesystem failures, invalid input and failed external commands.

## Commits and verification

Keep feature-level commits reviewable. Do not mix unrelated features, refactors, dependency changes and formatting. Group related files together; split a multi-feature task in review order.

Run root `pnpm typecheck` and `pnpm lint`. For CLI changes also use the actual CLI package's typecheck/lint scripts. Inspect each target manifest and existing tests rather than assuming a universal test command. Behavior changes require targeted tests; interaction changes require end-to-end evidence.

Report exact executed commands, results and unverified boundaries. Missing test entrypoints, pre-existing failures and environment limitations are not passing results.
