# Council CPU security and harness gates

This shared-package change provides CPU-side gates for rows 3403, 3410, 3417, 3422 and 3424. Local Host remains the owner of task state, launches, approvals, persistence and child cleanup. These modules have no process, filesystem, network or model side effects. Tests use their source entry points. Package exports and production call-site wiring are integration work outside this change's file ownership.

## Import and launch admission

An external session is projected onto a bounded display-only transcript. Only a title and historical user or assistant text cross the boundary. All extra fields are omitted, with counts by redaction category. Invalid transcript structure refuses the import as a whole. Opening or forking this projection requires fresh local identity and approvals, and cannot replay recipe templates or tool calls.
The onboarding Sessions step follows the same rule. Read the original Claude transcript in place.
Persist the visible history only. Never archive a second copy of the raw JSONL in agent configuration,
overwrite files from an earlier import or modify the original.

The desktop launcher supplies a trusted base environment and a separate ambient dotenv source. The gate admits only exact project-approved dotenv keys. Runtime loader and shell hooks are forbidden even if configured. The launcher must supply only the returned environment to the child and must never merge dotenv into the parent environment before filtering.

## Subagent lifecycle

One breaker belongs to one subagent run. The owner supplies elapsed-time observations from a monotonic clock, including idle deadline ticks and pre-dispatch checks. The breaker reserves turns and accounts for input and output tokens, then records tool outcomes by canonical arguments and error signature. Repeated failures within a bounded run of failed calls trip even when alternated. A successful call clears that run. A terminal decision is sticky and returns directives to pause the subagent, abort its turn and terminate owned child commands. A new run gets a fresh instance. The owner drops stale callbacks with its run identity before invoking the breaker.

## Verifier evidence

The verifier hashes ordered normalized candidate/test pairs, rejects reused bodies and family identifiers, and requires an owner-controlled family inventory for statistical claims of independence. Language-aware tokenization is a trusted adapter contract. Each declared language must have exactly one compiled probe for each of filesystem, network and exec, with a reached syscall and an OS permission denial, bound to signed parent evidence.

Witness admission requires a fresh parent nonce, one exact marker on the isolated channel, close-on-exec and child-unwritable metadata from the trusted launcher, and a pinned owner signature over the full witness evidence. Promotion must be explicit and cover at least three runs. These validators verify attestations. The caller owns the actual kernel sandbox and must collect evidence outside candidate control.

Speculative receipts are checked by bounded reachability over per-round proposals and counters. Ordinary and alternate matches, fallback emission, stop cause and budget are part of the transition rules. A matching swapped alternate emits EOS immediately. V1 policy hashes the legacy fields when the new flag is absent, and V2 binds the explicit flag. Staging uses an owned byte copy, an exact path inventory and SHA-256 for every file, including shortlist configuration. The same immutable copy supplies all validated bytes to the caller. Git object IDs bind ordinary files and LFS pointer blobs, with LFS SHA-256 additionally required for LFS files. A revision override must equal the independently verified commit for that snapshot.

Pre-registration pins the entire initial capsule. Receipt timestamps strictly follow registration and each attached receipt has a distinct hash. Required evidence includes a positive control, killed known-dirty mutants, the exact unprivileged teacher slice, zero contention, fixed work, stage snapshot hashes and a rerun command. Updating a capsule keeps its pinned registration and existing corrections byte-equivalent under canonical JSON.

## Agent episode

The episode owns a canonical Token-0 tools array and keeps its bytes stable. Phase dispatch spends a cap on admitted calls only. The episode rejects duplicate canonical tool arguments including test runs until a successful edit increments the edit epoch. Zero-edit refusals have a bounded streak and never clear on a successful test run. Stall recovery can raise zero temperature to 0.25. Separate transcript operations preserve active tool-call reasoning and strip hidden thinking from displayed and cross-turn content.

Batch edits stage exact unique matches in a private file map. JSON uses its built-in parser. Recognized programming languages need a trusted AST validator, and other files receive a structural bracket check unless a validator is supplied. All changed files must pass before the storage owner can publish the complete snapshot as one transaction. Trailing search/replace blocks are parsed as a complete suffix. Observation compaction preserves the ends of the transcript and bounds retained observation text. A test verdict records both executed count and whether all executed tests passed.

The Verify-Loop shares one 180-second monotonic deadline across up to three attempts. Each attempt binds one reproduction check to a clean base and a distinct patch, in order. Only a reproduced assertion failure followed by a patch pass on the exact same check qualifies. Timeouts, infrastructure failures and empty runs never qualify.

## Verification boundary

CPU tests exercise positive and adversarial evidence, including exhaustive small speculative transitions. Production desktop launches, live model/tool canaries, native sandbox/descriptor enforcement, integrated atomic persistence, the edit latency target and remaining row-level gates require separate acceptance.
