# CLI schema contracts and Zod 4 migration

The CLI contracts package owns runtime schemas and their provider-neutral JSON Schema projection. It uses the same exact public Zod 4 version as the existing CLI adapters/bootstrap and shared contracts: 4.6.5. Schema validation remains at the existing tool, hook, protocol and workflow boundaries; this migration adds no state owner or side effects.

## Compatibility rules

- Preserve every existing wire field, declared minimum/maximum, default, custom refinement, stripping/passthrough/strict policy, and permission/approval requirement. Existing contract integers accept finite JavaScript integer values under their declared limits; adopting Zod 4 must not silently add safe-integer bounds. A contracts-owned public refinement retains this rule and declares the integer JSON type. Non-finite numbers are outside JSON wire values.
- Records keep string keys and the existing value schemas. Unknown-valued fields retain their established optionality, including the generic submit_result declaration. UUID spelling and minute/second UTC calendar timestamps retain their accepted wire values through public contract-owned refinements. Current default values are already valid outputs with no optional outer wrapper or transforming default; their established parsing is covered by regression cases.
- Built-in tool contracts declare their provider schemas with the lazy form of the single converter (`lazyToolJsonSchema`), which runs the same projection on first use and yields byte-identical values (specs/cli-startup-performance.md).
- Built-in tool JSON Schema describes canonical tool inputs. Native Zod conversion uses input projection, inlines reuse and rejects cycles/unrepresentable types. The installed native converter projects preprocessing pipes through their existing typed terminal schema, preserving the Boolean/number provider type while the runtime retains supported semantic string/number coercion and clamping. Ordinary string transforms project their input, not output.
- Plain stripping objects retain the established provider additionalProperties:false projection; strict objects also reject extra fields. Explicit passthrough/catchall remains available. The existing provider subset normalization, reference stripping and draft URI remain owned by the single converter. Unsupported conversion must fail instead of advertising an unconstrained schema.
- Preserve default optionality, descriptions, union branch structure and the core validator's exactly-one semantics. The converter retains the prior compact form for unchecked primitive alternatives and deduplicated literal/enum alternatives. Checked or wrapped alternatives retain separate oneOf branches before native compaction; overlapping number/integer branches must still reject an integer at the core boundary. TaskOutput continues requiring task_id,block,timeout in the provider definition while runtime defaults remain supported.
- Hook invalid-output diagnostics retain the same error classification, recovery flag, event and bounded issue paths/array. The supported Zod issues accessor replaces the removed errors alias. No consent, approval, execution admission, effect scope or permission policy changes are authorized.

## Acceptance cases

Exercise actual migrated public schemas against the existing Zod 3 baseline: canonical and legacy Skill inputs; Bash/Edit Boolean and number semantic inputs; TaskOutput defaults/required fields; finite integer values beyond safe-integer limits under existing declared bounds; clamped ListWorkflowRuns limits; strict and plain-strip unknown fields; string-keyed records including __proto__/constructor data keys; workflow defaults/refinements; permission-denial payloads; hook invalid-output diagnostic paths. Compare every exported built-in provider JSON Schema and validate representative provider arguments through the existing core validator. Verify no empty schema replaces typed preprocessing, unresolved refs/cycles or unsupported output types.

Targeted runtime/schema tests and private source noEmit/lint checks establish source readiness. Root-owned fresh agent/desktop and ordinary/SEA production builds plus actual model/tool/native consent gates qualify packaging/runtime separately. A pre-migration Zod 3 candidate remains immutable and is not evidence of migrated behavior.

The current provider catalog contains 225 schemas (the count had drifted to 224 before row 1413), including
`ComputerUseGroundTargetInputJsonSchema` and `ComputerUseGroundTargetResponseJsonSchema` added
alongside the earlier 220-entry catalog, and `ComputerUseGroundTargetModelResponseJsonSchema`
(row 1413): the grounding model's answer (integer corners on a 0-1000 grid) projected into the
structured-output subset local engines compile (`anyOf` for the type-disjoint nullable box, number
bounds moved into descriptions, integer bounds kept), which is what the grounding tool sends as
`responseJsonSchema`; the tool validates the parsed answer with the runtime schemas before it
reports coordinates. Its regression validates every current exported schema;
the count does not replace the per-schema draft, reference, type and serialization checks.

## Primary documentation

[Zod 4 migration guide](https://zod.dev/v4/changelog) and [native JSON Schema](https://zod.dev/json-schema) define public APIs. Zod 4 changes preprocessing, integer safety and error/default/unknown handling; this specification explicitly preserves existing product contracts. The legacy zod-to-json-schema 3 converter cannot consume true Zod 4 schemas and is removed from this package's direct dependency/importer. Other packages' legitimate legacy dependencies and notices are preserved.

## CLI module maintenance and public compatibility

The contracts, CLI command entrypoints and TUI composition retain their existing public package exports while implementation files are split into cohesive leaves below the current 400-line lint limit. This is a source organization change: no lint suppression, limit increase, wire-field change, validator replacement or acceptance relaxation is part of it. Runtime schema objects remain single instances; leaves import their dependencies directly and existing entrypoints re-export the same declarations. Session storage ports retain every transaction, immutable receipt and current-owner preparation method.

The event reducer remains the one event-to-session projection path. Its per-instance handler table composes lifecycle, queued-input and tool/permission handler families in the existing order; replay, queue position, context usage and permission decisions retain their current rules. The CLI run entrypoint retains parsing, validation, environment preparation and restricted-mode admission before dispatch. Plugin content review still precedes the install/update call, requires the same interactive approval, and closes its readline interface in the same finally block. Runner-task commands keep their existing SSH identities, timeouts, transfer ordering, branch compare-and-swap and temporary-file cleanup; only pure prompt, status, detail and identity projections move to a helper.

TuiApp remains the owner of composer state and refs. Extracted composer bindings only memoize the existing slash projection and callbacks against those owner-provided values. Keyboard control keeps the same live refs, callback dependencies, key precedence, cancellation and submission path; its options type moves without adding a second state owner. No interface layout, preferences, clipboard operation, model selection or startup submission behavior changes.

Qualification uses the unchanged public contracts/CLI/TUI typecheck and lint scripts, existing schema/JSON Schema and event-reducer regressions, runner/plugin/CLI admission checks, and existing mounted TUI controls. Root architecture/freshness gates and ordinary CLI/TUI packaging remain required. A private static extraction review is not an executed lint, typecheck, runtime or app acceptance result.
