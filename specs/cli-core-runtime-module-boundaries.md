# CLI Core runtime module boundaries

The CLI Core package keeps its existing public package exports and runtime contracts while dividing oversized implementations by their current responsibilities. This is an organizational change. It does not add a new command path, runtime owner, persisted state, permission policy, retry or product setting.

## Owners and interfaces

`AgentRuntime` remains the sole owner of its session, turn, branch generation, foreground lease, steering reservations, pending input sequence, runtime command queue, cached model context and shutdown state. Adjacent runtime functions operate on the same `AgentRuntimeInternal` instance through explicit `this` binding or the existing runtime parameter. Type-only method contracts describe that owner without importing its implementation at runtime. Public runtime signatures continue to be exported from their current modules.

`PermissionService` retains its session permission rules, turn sandbox grants and browser-site grants. Evaluation helpers receive the owner's existing state or bound decisions; they do not grant, retain or normalize a second permission state. Ask, Deny, approval escalation, offered-tool admission, private-state guards, sandbox provenance and full-access refusal remain substantive requirements.

`InMemoryHookRunner`, `BackgroundTaskTracker`, external-agent timeline objects and the run-code kernel registry retain their existing instance or session lifetime. Helpers split presentation, immutable declarations and phase calculations from those owners. They never create another accepted queue, lifecycle registry or cache.

## Runtime responsibilities

- Steering admission, active-turn lifetime, held input reservations, pending-input editing and draining are separate cohesive functions. Their original order, reservation identifiers, branch/epoch comparisons, lease acquisition and release, rollback and event persistence stay on the same runtime.
- Fork identity mapping and immutable transcript projection are separate from atomic fork persistence and the public fork commands. The atomic store call remains the only fork commit. No partial child or goal state is published as success.
- Model request preparation, stream accumulation and model-step completion remain ordered phases of one request. Stream callbacks capture the same request-local state, preserve the same cancellation signal, and use the same tool coordinator and persistence anchor.
- Turn preparation, execution and finalization preserve the original `try`/`catch`/`finally` boundaries. Telemetry, input settlement, target accounting, heartbeat cleanup, cancellation and foreground release remain attached to the same turn.
- Compaction selection, provider summary work and persistence retain the existing context snapshot, retry limits, checkpoint ownership and failure compensation. File rewind keeps the same journal, inode/path provenance checks and compensation path.
- Background task observation, typed cancellation and notification projection use the existing task registry and waiter ports. A helper cannot stop an unrelated process or report an unresolved task as closed.

## Tool and workflow responsibilities

Tool entry factories retain their exported names, exact metadata, schemas, model content, approval gates, effect scope, maximum output and timeout policies. Declaration groups preserve their original registration order. Tool execution still validates the offered tool and input before permission admission, runs the same pre/post hooks, preserves privacy filtering, binds the original execution deadline, and records the same result or error.

Computer Use, App Control, terminal, Bash, file read, web search and run-code implementations continue to use their existing public ports. Module extraction adds no raw platform I/O. Read-state and kernel maps have one owner and retain their original cleanup rules. Workflow projection helpers preserve graph validation, retry statuses, cancellation and cycle refusal.

## Dependency and compatibility boundary

New files are adjacent Core implementation or type leaves. Cross-package edges use checked-out public package interfaces. Dependencies point from an entry module to its implementation leaves and from effectful phases to pure types/projections, without a runtime cycle back through an entry barrel. Existing public entry modules re-export their original APIs and runtime validators. No tests, schema values, error values, model precision, tolerances, configuration defaults or limits change.

This change requires the unchanged Core package lint and typecheck commands, root typecheck/lint/architecture/freshness gates, and the existing affected runtime, permission, tool, workflow and normal CLI regression controls after integration. Private text extraction and line counts do not qualify runtime behavior. Real Electron, model, external process, offline and restart acceptance remain separate gates.

## Extracted bindings

Event persistence imports the existing private-shell title constant from its original session-context module. Model tool-result projections preserve the original string-keyed tool-call map; background task projections import the same snapshot union through their adjacent type contract. These bindings do not add a public API or change runtime admission.

`websearch-backends.ts` retains the original process-local DuckDuckGo spacing clock with its reservation and test-reset functions. The parsing leaf holds no mutable spacing state. Reservation order, the minimum interval, cancellation and the no-retry policy remain unchanged.
