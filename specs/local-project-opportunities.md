# Local project opportunity intake

## Scope and current behavior

This specification defines candidate behavior and gates; it does not change product behavior, install engines or qualify model support. Existing assessments and the OpenAI experimental/discontinued research policy remain intact.

## Ownership and interfaces

The window Local Host remains the owner of tasks, approved tool effects, workspace identities, context, memory and execution receipts. Agent communication remains stdio. Main continues to own native windows/processes and the existing training supervisor where applicable; it does not acquire task state from these projects. UI uses existing service hooks/public contracts and platform ports. Future adapters require runtime-validated protocols and the checked-out toolchain. No reference project's router, memory database or governor becomes a competing authority.

EngineGovernor remains the single native admission authority. Runtime/encoder/cache identity belongs to the existing artifact compatibility contract. Code-map context and memory projections reuse their existing owners; graph-derived readiness cannot override current source/check evidence or CommandInbox admission. Workspace identity is `workspaceIdentity?.trim() || workspacePath`; remote IDs and workspace identities must survive persistence and reconnect. A filesystem path is not a remote identity.

## Candidate contracts

### row1540 — Runtime-bound embedding and cache compatibility identities

Bind recorded embedding/cache/runtime identities to the exact built dependency revisions and relevant processing configuration; detect stale artifacts and offer scoped rebuild while preserving source files and user data.

Proposed owner: Existing native embedding/cache owners and model revision contracts. Adjacent rows: 1457, 1458.

- Change a pinned runtime/tokenizer revision and verify Package.swift, Package.resolved, packaged receipts and saved index identities agree; reject the old identity with a clear rebuild action.
- Adverse tests cover changed pooling/config/adapter, corrupt manifest, checkpoint replacement, restart and remote workspaces with identical filesystem paths; preserve documents and unrelated profiles.

### row1541 — Separate native-engine and application benchmark timing

Record independently observed preparation, pure prefill, raw first-token, decode and visible application reply timings under the same pinned workload, with explicit cold/resident/cache and terminal boundaries.

Proposed owner: Existing EngineBenchmark owner and app benchmark service. Adjacent rows: 499, 1451.

- Measure exact token IDs/counts, producer completion, warmup, cache policy and stage clocks; do not label end-to-end TTFT as pure prefill. Include raw samples and small-output/zero/invalid-clock cases.
- Run cold/resident/fresh-KV/reused-KV pairs, cancellation and producer error; join GPU work before releasing admission. Source macros and kernel-only probes cannot establish whole-app throughput.

### row1542 — Preregistered benchmark claims with verifiable evidence and corrections

Persist one falsifiable claim, an immutable preregistered decision rule, successful instrument controls, exact environment and hash-verified raw receipts; render verdicts and preserved corrections from the recorded rule.

Proposed owner: Existing evaluation/report receipt owner. Adjacent rows: 1451, 1423.

- Reject a backdated or edited registration, missing/failed/unrun control, hash mismatch, unavailable receipt or undeclared exclusions; distinguish inconclusive from refuted.
- Rerun the frozen decision on raw measurements, preserve the original wrong number beside corrections and a successor link; no automatic public posting or acceptance promotion.

### row1543 — Freshness-bound task context packets with coverage and budgets

Compile compact task-specific code context from symbols, relationships, diagnostics and tests, with exact workspace/revision identity, observed freshness, retrieval coverage/omissions and a bounded serialized packet.

Proposed owner: Existing Local Host code-map/context tool owner. Adjacent rows: 1233, 1338, 1260.

- Test add/edit/delete/rename, same-size/mtime changes, oversized/skipped/symlink files and stale watch caches; refresh or mark unavailable instead of interpreting zero hits as proof.
- Enforce the complete serialized envelope budget including provenance and fallback fields; compare paired task success and total context/model cost against existing retrieval. No hidden indexing outside the authorized workspace.

Implemented 2026-10-11 by the Local Host code-map owner as the `CodeMap` tool action `packet`
(`specs/code-map.md`, "Task context packets"): a compact `orvlet.code-context/1` envelope compiled
from the symbol graph, relationships, tests and caller-supplied diagnostics, carrying the exact
workspace key/root and the recorded and observed Git revisions, the freshness the packet observed
itself (stat walk plus sha256 of every file it names), per-file verification states, retrieval
coverage and omissions, and a budget that bounds the complete serialized envelope including
provenance and fallback fields. Zero hits are never proof of absence; the agent path re-parses
exactly the files a content hash found stale (including same-size same-mtime rewrites the size/mtime
reuse cache keeps) or reports freshness as stale/unavailable. The code map walks and reads only the
authorized workspace root. "Stale watch caches" is covered by the two caches this owner has: the
incremental size/mtime reuse cache (tested against same-size same-mtime rewrites) and the in-memory
index view (tested against an index file rewritten by another window); the code map itself runs no
file watcher.

Executed: `packages/services/test/codeMapPacket.test.ts` 9/9 on real fixture workspaces and a real Git repository (add/edit/delete/rename, same-size same-mtime rewrite with restored mtime, oversized/secret/outside-the-project files and an indexed file replaced by an outside link, stale caches, zero-hit wording under clean and unavailable freshness walks, envelope budgets 256–8,192 plus the refusal below, workspace identity and scope); round 2 `packages/services/test/codeMapPacketProtocol.test.ts` 3/3 (packet over `interaction/codeMap` through the real agent service with the production `queryCodeMap` wiring, validated with the CLI port's response schema; foreign-workspace refusal; same-size rewrite repaired over the wire); the existing code-map suites 33/33; `apps/orvlet-cli/packages/core/test/code-map-tool.test.ts` 4/4; `packages/ui/test/codeMapSection.test.ts` 1/1; `pnpm typecheck`, `pnpm lint` (0 errors), `pnpm architecture:check` (0 violations), `node scripts/check-workspace-freshness.mjs`. Paired comparison (`paired-comparison.ts` + `paired-model.py` in this row's receipt, model `mlx-community/Qwen3-1.7B-4bit`, greedy): 8 graded code tasks, packet arm 8/8 at 10,158 prompt + 133 completion tokens total versus the existing retrieval arm (map 1,024-token budget + search limit 8) 5/8 at 4,206 prompt + 100 completion tokens; the baseline answered from stale content on both same-size-edit tasks and mis-attributed the diagnostic line.

Not run: the repository-wide `pnpm` gate (controller runs it after merge); a real Electron run of
the packet path (the tool, protocol and Host service chain is now exercised end to end; no real
window rendered and no model-loaded agent turn ran); real-provider or network paths; models other than `mlx-community/Qwen3-1.7B-4bit`;
a baseline over every existing retrieval action; multi-turn task success. Full evidence and limits:
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1543/`.

### row1544 — Opt-in receipt-bound verified repair memory

Remember and recall prior bug/fix examples only after trusted exact-check receipts pass, bound to source revisions, workspace identities and encoder identity; present them as references that require current re-verification.

Proposed owner: Existing Local Host task memory and repair receipt owners. Adjacent rows: 38, 1083, 1456.

- Failed/unrun/cancelled/missing-tool checks never enter verified recall. Record the actual approved command, original failure, applied diff, source/environment/encoder and post-change result.
- Test restart, stale/replaced encoder, changed project, low-similarity refusal, import downgrade, deletion and same-path remote identity separation. Recheck every reused fix before applying through normal patch approval.

Implementation slice: `packages/shared/src/verified-fix-memory.ts` (export `@orvlet/shared/verified-fix-memory`) is a pure admission and recall store. Admission accepts a fix only when the original check is an observed `failed` stage with an observed tool, the verification is a checked receipt after an agent turn in the same run and workspace identity, every stage of the same check passes with an observed tool, source revisions and dirty status are known, and the diff bytes match their SHA-256. Timed-out, unrun, cancelled, untooled and still-failing checks are refused. Recall is scoped to `workspaceKey = workspaceIdentity?.trim() || workspacePath`, requires the same encoder id, version and digest, requires the entry's source revision to equal the current revision, applies a token-similarity floor (default 0.5), and returns references with `requiresReverification: true` and `applyPolicy: "normal-patch-approval"`. Snapshots are re-validated on import; a newer schema is refused and an older admission never replaces a newer one for the same id. Deletion removes entries and whole workspaces.

Executed: `pnpm exec tsx --test packages/shared/test/verified-fix-memory.row1544.test.ts` 9/9.

Product wiring (opt-in setting, Host-owned persisted store, admission bound to the receipts the runtime's CommandInbox stored, recall in the repair follow-up, deletion): [verified-repair-memory.md](verified-repair-memory.md).

Not run: the runtime wiring (no persistence in the Local Host, no CommandInbox command, no UI, no patch-approval integration), real Electron runs, real-model verification, and encoder production. The row stays Missing until those paths are built and accepted.

### row1545 — Shadow-first bounded adaptive workflow and model routing

Evaluate adaptive routing or graph transition ranking behind deterministic authorization, validity masks and budgets; compare static, shadow, route-only and full interventions before explicit promotion.

Proposed owner: Existing Local Host run/CommandInbox owner; policy is advisory. Adjacent rows: 1432, 1456.

- Static and shadow must produce equivalent authorized actions under paired logical identities, prompts and seed controls; policy may rank only host-admitted choices, with one generation/effects owner.
- Use sealed held-out workloads and counterbalanced arms with repair, verification, memory and fallback costs. Refuse invalid/stale choices, exhausted budgets and false success; crash recovery cannot replay an unresolved side effect.

### row1546 — Explicit provider canaries and stream-aware circuit recovery

Allow an explicitly selected provider canary with exact backend identity, health-based circuit admission and reviewed rollback, recording partial stream failure and avoiding hidden cross-provider replay.

Proposed owner: Existing provider dispatch owner, not an extra proxy router. Adjacent rows: 1432, 1451.

- Test exact manual backend selection, one half-open trial, timeout/protocol failures, concurrent config reload and reviewed rollback under fake faults and real configured endpoints.
- Once bytes or tool effects are emitted, record an incomplete turn and require explicit recovery rather than replaying on another provider. Client abort differs from upstream failure; never change privacy/destination policy silently.

### row1547 — Memory-budgeted full-model MoE expert streaming

Run a supported complete MoE checkpoint with bounded resident dense/expert/KV tiers and on-demand disk expert loading, retaining checkpoint routing semantics and recorded placement/resource limits.

Proposed owner: Existing native engine model host and single EngineGovernor. Adjacent rows: 584, 1293, 1457, 1458.

- Compare resident/reference and streamed outputs on exact teacher-forced routes, tensor layouts and declared precision tolerances; no expert removal or altered router may inherit the source artifact identity.
- Test changing routes, corrupt/missing expert shards, disk pressure, long-context KV growth, cancellation, unload/restart, simultaneous requests and real app limits. Measure TTFT, decode, disk traffic and worst quality regression on held-out tasks.

### row1548 — Verified training data admission with explicit unjudged outcomes

Admit generated training/repair examples only when the declared domain verifier actually executes and passes; preserve failed, skipped, unknown and incomplete judgments with source and toolchain provenance.

Proposed owner: Existing reviewed dataset/recipe owner and approved verifier executor. Adjacent rows: 1420, 1421, 1422, 1423.

- Missing compiler/interpreter, no-op audit, absent constrained_decode, timeout and malformed tool output remain unjudged or failed; they cannot enter gold data or claim a verified repair.
- Bind actual verifier/harness versions, positive/negative controls and diagnostics to each example. Compare domain validators with real execution; static design/music checks do not establish aesthetics or broad expertise. No automatic downloads or arbitrary subprocess bypass.

### row1549 — Local scenario and failure-injection regression simulations

Run user-selected bounded agent scenarios with branch expectations, deterministic fault injection and independently evaluated outcomes, comparing observed traces with exact scenario/model/tool revisions.

Proposed owner: Existing evaluation runner and Local Host tools; isolated fixture workspaces. Adjacent rows: 1240, 1471, 1456.

Implementation contract (synthetic, pure grader): `specs/scenario-regression-simulations.md`; module `packages/shared/src/scenario-regression.ts`. The harness that runs scenarios and the real Electron/model acceptance remain open.

- Test prompt injection, denied tools, timeouts, partial streams, changed files and restart against declared expected branches/outcomes; retain full denominator, refusals and unavailable judges.
- Keep synthetic environment results separate from real Electron/model acceptance. Use explicit model/provider costs and normal tool approval. Independently implement restricted enterprise-dependent pieces and keep tracing local without registration/heartbeat uploads.

### row1550 — Contention-aware Apple unified-memory MoE placement qualification

Investigate exact CPU/GPU expert placement using measured Apple unified-memory contention, synchronization, KV growth, memory pressure, energy and thermal behavior, with an unchanged static baseline and explicit benefit gates.

Proposed owner: Existing EngineGovernor admission and native execution provider. Adjacent rows: 1110, 1228, 1293, 1547.

- Freeze independent CPU/GPU expert-service curves and static baseline; run shadow choices before any adaptive execution, preserving exact checkpoint output tolerances.
- Counterbalance quiet and contended physical-Mac runs and separately ablate placement/cache/state anchors. Refresh prior art before novelty claims. Discrete-GPU PCIe equations, estimated bytes and primitive smokes cannot prove Apple end-to-end benefit.

### row1551 — Revision-bound evidence graph with assertion and receipt authority

Represent work, source snapshots, changes, decisions and validation as a local temporal evidence graph that distinguishes model assertions, verified source-object metadata and deterministic receipts; readiness requires complete current-revision evidence.

Proposed owner: Existing Local Host memory/receipt owners; graph is a derived projection. Adjacent rows: 38, 1424, 1456.

- Model-written nodes, relations and imported snapshots remain unverified; a verified comment identity cannot prove its contents. Check executed SHA separately from trusted validated SHA.
- Reject readiness on missing pages/logs, unverified/partial enumeration, hash gaps, stale receipts or unresolved blockers. Preserve superseded decisions and scoped handoffs; same-path workspaces do not merge and graph projections cannot override tool admission.

## Admission, failure and migration

No hidden provider switches, uploads, retries, package/model downloads, entitlement fabrication, telemetry or registrations. An advisory policy ranks only currently admitted actions and cannot authorize tools or effects. Canary fallback after partial output or effects requires explicit recovery. Durable unresolved invocations cannot be automatically replayed. Cancellation joins actual work before releasing leases and stale results cannot commit after owner/run replacement.

Compatible saved artifacts use exact runtime/model/processor/adapter identity. Incompatible artifacts are refused or offered a scoped rebuild; original sources, chats, user settings and unrelated indexes remain preserved. Memory imports downgrade assertions, enforce workspace scope and retain temporal provenance. Missing toolchains/judges are unjudged, never verified success. Existing source/current-revision evidence remains authority.

## Verification boundary

Before code changes, generate architecture context, review the relevant current contract and update its owning behavioral spec. Implement only through approved public interfaces. Run typecheck, lint, architecture and freshness plus targeted positive/adverse behavior checks. Then qualify the exact model, hardware, resource lifetime, offline/restart and real Electron user path required by the row. Test recipes and current third-party source are not acceptance receipts. Report synthetic, source, primitive, model and app gates separately; do not promote rows based on configuration alone.

#### row1551 implementation slice (pure derived projection)

Status: the authority model and readiness evaluator are in `packages/shared/src/evidence-graph.ts` (pure, no IO, no tool-admission hook). The task projection over the Local Host receipt and memory owners, its service and the desktop Task evidence view are specified in `specs/evidence-graph.md`.

Contract:

- Every node carries one authority: `model_assertion` (model-written nodes and relations, and imported snapshots), `verified_source_object` (identity or metadata of a source object that was checked; it proves identity only, never the contents), or `deterministic_receipt` (a recorded check with executed and trusted validated revisions, log hash and artifact hashes).
- Nodes are temporal: each has `observedAt`; `asOf(graph, t)` returns the projection at or before `t` without deleting anything. Superseded decisions remain in the graph; only `activeDecisions` excludes them.
- Workspace identity uses `workspaceIdentity?.trim() || workspacePath`. Nodes from different workspace keys are never merged, even when paths match.
- `evaluateReadiness` returns blockers instead of throwing. It is ready only when, for every required check, there is a `deterministic_receipt` for the exact current revision with status `passed`, `sha.executed` and `sha.trustedValidated` equal to that revision, a `logHash` and complete enumeration, and no unresolved blocker node for the current revision exists. Model assertions and verified source objects cannot satisfy a check.
- The result always carries `authorizesTools: false`. The graph cannot admit a tool, change a permission or override CommandInbox admission.

Executed (see the row1551 receipt README for exact commands): unit tests in `tests/evidence-graph.test.ts` covering positive readiness, each blocker class, the separation of executed and trusted SHA, temporal projection, superseded decisions and workspace keys.

Not run: real Local Host persistence, real Electron user path, owner-observed model-driven graph construction, and a complete source audit of the 22 reviewed folders.
