# CLI bootstrap module ownership

The bootstrap package keeps its declared public exports and its existing runtime owners. Splitting a module to meet the repository line limit must not move state, admission, cancellation, persistence, or permission decisions to a new owner.

## App contracts

`app/types.ts` remains the compatibility export surface for the existing app contracts. Its same-directory type-only leaves separate creation and host options (`app-options.ts`), prompt and input admission types (`prompt-types.ts`), the app facade (`app-port.ts`), workflow facade methods (`app-workflow-port.ts`), and protocol entry options (`protocol-entry-options.ts`). The app facade extends the workflow method interface without changing its method signatures, optional capabilities, result types, or local admission callback.

These modules define types only. They do not initialize state or perform I/O. Existing callers continue to import the same symbols from `app/types.ts` or the declared bootstrap package entry. Runtime ownership remains in the app, session facade, workflow services, and protocol hosts; all existing approval, workspace identity, lease, stale-run, and CommandInbox boundaries remain in those owners.

## Plugin manager projections

`plugin-manager-port.ts` retains its one pending content-review map, dependency closure, plan recomputation, approval digest comparison, expiry checks, storage locks, and apply operations. The same-directory `plugin-manager-projections.ts` owns only the existing pure component projections, plan hashing, identifier parsing, visibility predicate, and bounded approval summary. Its function bodies and limits remain unchanged, and it does not read files or hold accepted state. The original port remains the public creation entry and the sole owner of install, enable, disable, and remove ordering.

## Script workflow runtime options

`script-workflow-runtime.ts` retains the runtime instance, concurrency limiter, call index, workflow and activity persistence, child dispatch, worktree admission, cancellation composition, and final unsubscribe. Its same-directory `script-workflow-runtime-options.ts` holds only the unchanged dependency and invocation option types. The runtime continues to re-export `ScriptWorkflowRuntimeDeps` for compatibility; its entire class body and its limits remain unchanged.

## World-read argument projection

`workflow-world-read.ts` retains its execution dispatcher, private-state sandbox guard, declared command admission, hardened Git verification, workspace path policy, output caps, and all port calls. Its same-directory `workflow-world-read-arguments.ts` contains only the existing positional argument checks, optional argument handling, timeout parsing, structured cap error construction, and bounded value-shape description. Their original bodies, error codes and messages, shared caps, and call sites stay unchanged; the leaf has no I/O or accepted state.

## Dynamic workflow event projections

`dynamic-workflow-run-launch.ts` retains journal sequence capture, actor runtime and worktree creation, session rehydration, session and task-link persistence, model pinning, event delivery, and script launch ordering. Its same-directory `dynamic-workflow-run-event-projections.ts` holds only the existing bounded event and progress payload projections. Both function bodies, payload field names, limits, optional metadata, actor session identity, and resumability calculation stay unchanged. The original launch module re-exports both projection functions for its existing callers; the leaf has no state or I/O and does not import the launch owner.

## Workspace hook review mutations

`WorkspaceHookReviewController` remains the one concrete controller and owns the admission and coordinator references, review registry, generation, supervised-flow map, mutation queue, storage promise, clocks, and identifier creation. Its same-directory abstract `workspace-hook-review-mutation-methods.ts` contains only the existing response and toggle methods, which operate on that same instance through erased member declarations. It constructs no state or helper controller. All original validation, policy checks, write-commit invalidation, trust persistence, telemetry, review resolution, event emission, refresh ordering, and awaits remain in the same method bodies. The concrete controller retains construction and every other method; internal members used by the inherited methods are protected without adding public operations.

## Verification

Use the existing bootstrap build, typecheck, and lint scripts with nonzero source coverage, the normal CLI typecheck, and the retained app, input, workflow, and protocol controls. A private source extraction or static line estimate does not qualify those checks or an app or provider runtime.

## Bundled plugin source projection

`bundled-plugins.ts` remains the single seeding coordinator and cache mutation owner. Its existing retry budget, shared seed-lock deadline, temporary copy, verified promotion, rollback and fallback order stay in that module. `bundled-plugin-seed-source.ts` contains the existing SEA/filesystem source resolution, exact file allowlist and mode/hash projections; it creates no retained cache, lease, queue or lifecycle owner. The helper returns source facts to the same coordinator. Existing public root resolution and all tests remain unchanged.

## Plugin operations and read projections

The `plugins.ts` public barrel retains its exact prior function and type exports. Adjacent discovery, marketplace, install, mutation, configuration and evaluation modules hold the existing complete operation bodies, while context, diagnostics and projection leaves hold their existing helpers. Each call retains the same config, content-review token, storage-lock, dry-run, managed-policy, approval and cleanup order; no module creates a second retained store, pool, lease or lifecycle. Imported helpers form a one-way graph and never import the public barrel. All original tests and public manifests remain unchanged.

## Session facade methods

`createSessionFacade` retains its single `closePromise`, current locale, registry selection reader and returned facade. Adjacent model-mutation and goal-status factories capture that exact dependency port and preserve the original method property order; they add no retained session, goal or selection store. The existing resource-close deadlines and model-selection persistence helpers are copied to same-layer leaves with their original bodies. All admission calls, hooks, target events, model switch checks, persistence awaits and error handling keep their original order. Public facade operations and tests remain unchanged.

### App construction

The app construction coordinator keeps its original lexical resource bindings, startup await order, provider runtime, session-driver lease, and final close/failure cleanup. Same-layer synchronous factories construct the existing adapters, admission callbacks, facade groups and optional operation groups at their original call points. Read-only construction accessors resolve those same lexical bindings; they do not retain a second accepted resource or session state. Resume preparation and the first-shell promise remain in the coordinator and are borrowed by a synchronous closure factory through explicit getter/setter access. The structural-search await stays between the original prefix and suffix runtime dependency fields. Callback runtime and late extension/broker references remain live reads. No helper introduces a new await boundary, provider selection, persisted fact, feature default, cleanup policy, export path or admission owner. Original tests and runtime assertions remain unchanged; combined quality must qualify the private split before source integration.


## V4 command admission and cold transcript reconstruction

The Bootstrap V4 module keeps the existing public entrypoints for command
admission, goal compaction, cold event merging and transcript hydration. Adjacent
modules separate pure reconstruction policies and type declarations from the
operations that use them. Public exports remain explicit and retain their
original names and types.

`CommandInbox` remains the sole owner of its in-flight, live-input, settled and
admission sequence maps. Its two FIFO gate registries remain distinct instances.
The gate implementation moves without changing acquisition or release order.
Permission decisions, stale revisions, idempotency and durable acknowledgements
continue through the existing command path.

The manual compaction functions retain their existing controller WeakSet,
deferred-input admission, background-turn lifecycle, residency finalization and
error class identity. Goal changes continue through the original handlers.

Cold event reconstruction continues to combine durable transcript facts with
the same eligible live events. Memory-event filtering, boundary anchors and
resequence operations move with their original function bodies. No helper
retains a second session or projection owner.

Transcript hydration retains one event sequence, one turn iterator and its
existing model/goal/compaction state for each call. Pure helper modules translate
message facts, parts and metadata. Building the durable compaction lookup is a
synchronous helper called at the original point in hydration; it returns the one
lookup used for that call and retains no state afterward. Its filtering and
first/complete-part preference are unchanged.

This is a module-boundary refactor with no protocol, persistence, permission,
provider or migration changes. Existing Bootstrap admission, compaction,
reconnection, hydration and repair regressions, the original CLI lint/typecheck
commands and repository architecture checks qualify the combined implementation.
Source comparisons alone do not establish those checks or real app acceptance.

## Legacy protocol module ownership

The legacy stdio protocol keeps the same public entrypoints while dividing implementation by responsibility. The protocol server remains the single owner of its runtime resources, context, reverse-request map, cancellation controllers, post-response outbox and connection state. Extracted initialization, dispatch and reverse-request operations receive explicit references or callbacks to that same owner. They do not construct another server, session registry, queue or controller map.

The V4 bridge factory constructs one persistent-command index, one command core Host, one command executor and one conversation gateway. Its setup watches and auto-drain retry timers remain in that factory. Cohesive Host method groups and gateway hook groups close over the same context and references; a deferred Host accessor preserves callbacks that refer to the completed core Host. Construction, spread order, request validation, input admission, persistence, FIFO promotion, lease checks, cancellation, replay and refusal branches retain their original order. The legacy-to-V4 dependency direction stays one way; a V4 implementation never imports these bridge leaves.

Plugin operations retain the existing configuration, content-review and storage-lock owners. Subagent and session projection leaves remain derived from supplied transcript, event and runtime views, with no independent accepted state. Workspace snapshot leaves retain one Git executable cache and the existing process/environment boundary, realpath/symlink/permission guards, refusal types, conservative bounds and separate plan/apply interface. Public imports continue through the original legacy modules; implementation leaves import concrete siblings and type-only contracts without a runtime dependency on a facade.

This is a structural boundary repair for the existing 400-line rule. It changes no schema, protocol field, permission policy, retention bound, precision, substantive test, acceptance criterion or shipped capability status. Package typecheck/lint, architecture/freshness and original protocol controls must qualify the combined source after Integration applies the exact patch. No source, test or real app acceptance is inferred from this private preparation.

### V4 gateway and product projection method boundaries

The original `ConversationV4Gateway` and `ProductProjection` entrypoints remain the
single concrete owners. Their field initializers retain their original order and
their constructor bodies retain the existing initialization, admission and timer
sequence. A synchronous `super()` enters a chain of abstract method classes that
has no constructor, initialized field, timer, database, accepted queue or mutable
state. Abstract field and method contracts emit no state and describe that same
instance. Internal methods use protected visibility across the chain; the public
entrypoints preserve their original named exports and callable signatures.

Gateway method leaves separate connection flow, event ingestion, index/config
subscriptions, conversation subscriptions, journal/workflow reads, attachment
reads, command admission, queue/row queries, lifetime cleanup and hydration. They
continue to use the original gateway's publishers, flush states, waiter maps,
`CommandInbox`, upload registry and binary-read cache. The method bodies retain
their original validator calls, awaits, owner/lease checks, cancellation rules,
reservation commit order and refusals. Error classes have one adjacent binding,
with their original constructors and public re-exports, so `instanceof` keeps the
same identity across the method chain.

Projection method leaves separate seeds and row targets, event application,
session/hooks, turns/model activity, streamed rows/tools, permission/admission,
steering/queue delivery, subagent/background work, configuration/review facts,
usage, compact/goal/fork facts and row indexes. They mutate only the original
projection's snapshot and side indexes. `cloneProjection`, `adoptProjection` and
atomic candidate construction remain at `ProductProjection`; no runtime leaf
imports that public root. Hydration replay and atomic acceptance retain their
existing shared/isolated boundaries. Pure helpers and type contracts have
one-way imports and add no independent projection or transport authority.

This is a structural extraction. Protocol schemas, event ordering, public
barrels, FIFO/admission, leases, replay, permission handling, limits and existing
test assertions remain substantive. Package lint/typecheck and original V4
behavior controls must qualify the integrated result; private source preparation
does not qualify an application or ledger capability.

### Conversation topic publisher method boundaries

`ConversationTopicPublisher` remains the one concrete owner of its projection,
retained delta log, subscription map, connection map, sequence/serial counters,
clock, limits and wire-size accounting. Its original field order and constructor
statements remain at the public entrypoint. A synchronous `super()` enters
abstract method classes with no constructors, initialized fields, timers,
accepted queues or other mutable state. Their abstract contracts describe the
same publisher instance; internal access is protected across that one chain.

The adjacent leaves separate seed/target reads, profile-filtered snapshot
measurement, bounded event ingestion, subscription creation, flush/membership,
resync rollback and frame reservation. Moved implementation bodies retain the
original runtime validations, bounds, profile filtering, coalescing, watermark
updates, connection replacement, in-flight reservation and commit/rollback
checks. Flush timing and physical delivery remain the gateway's responsibility.
No leaf constructs another publisher or creates a parallel subscriber pipeline.

The `rehydrate` and `tryBatchHydration` factories remain at the original concrete
root with their unchanged `ProductProjection` construction and adoption
behavior. The `currentSeq` getter reads that same projection. Pure buffer/byte
helpers and type declarations use one-way imports. The payload-limit error has
one unchanged class binding in its adjacent error leaf and is re-exported under
its original public name, preserving constructor, prototype, name, reason code
and `instanceof` behavior across callers.

This extraction changes module boundaries, not protocol behavior. Existing
retention, payload and subscriber bounds, public signatures/exports, replay,
reservation ownership and assertions remain substantive. Original package
lint/typecheck and publisher/V4 regression controls must qualify the integrated
result; private source preparation alone establishes no application capability.

Compiler qualification of the extraction must retain each original public binding and complete declaration boundary. Duplicate imports, incomplete declaration delimiters and missing same-owner type bindings are corrected without changing state, scheduling, permissions or assertions.

Extracted app factories explicitly name their result through the existing factory return type or the public `AgentRuntimeDeps` contract. Protocol dispatch imports the original validated method constants from their existing public modules. The stored-summary reader contract retains both the workspace identity and optional legacy task allowlist; narrowing that reader to the one-argument gateway view must not erase its migration input. These declaration bindings preserve construction order, accepted state, routing and existing assertions.
