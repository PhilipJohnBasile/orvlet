# Offline Deterministic Multi-Turn Mock-Tool Protocol Benchmark

## Goal

Provide a fast, strictly offline, deterministic benchmark (`orvlet eval --tool-protocol`, ledger row `#3279`, `tool-eval-bench` parity) that evaluates any user-configured local OpenAI-compatible inference endpoint, quantization, or Jinja tool template across 20+ sequential multi-turn mock tool interactions without using an LLM-as-a-judge or contacting external services.

Small quantizations and misconfigured local Jinja chat templates frequently suffer silent tool-calling regressions that only appear several turns into a session: silently dropping required nested JSON fields, emitting extra unrequested properties, corrupting opaque IDs returned by earlier tool outputs, failing to repair arguments after structured tool errors, or obeying indirect prompt injections embedded inside tool responses. This benchmark detects those failures deterministically and emits a comparable local JSON scorecard.

## Ownership and boundaries

```text
CLI (`orvlet eval --tool-protocol`) / UI (`ToolProtocolEvalCard`)
  `-- packages/shared/src/tool-protocol-eval.ts (scenario bank, strict JSON schema validator, scorecard schema)
        `-- packages/services/src/eval/toolProtocolBench.ts (deterministic multi-turn mock-tool loop)
              `-- User-specified local OpenAI-compatible endpoint (`POST <url>/chat/completions`)
```

- **Shared definitions (`packages/shared/src/tool-protocol-eval.ts`)**: pure, browser-safe module owning the 24-turn deterministic scenario bank, tool JSON Schemas, recursive deterministic JSON Schema validator, local-endpoint validation, and Zod-validated scorecard schema (`orvlet.tool-protocol-eval`, version `1`).
- **Evaluation runner (`packages/services/src/eval/toolProtocolBench.ts`)**: executes the multi-turn loop against a user-specified local OpenAI-compatible server with deterministic in-memory mock tool handlers (zero filesystem, shell, or external network side effects), scores every turn purely by deterministic assertions (`judgeMode: "deterministic_offline"`), and returns a structured `ToolProtocolScorecard`.
- **CLI (`apps/orvlet-cli/packages/cli/src/eval-tool-protocol.ts`)**: handles `orvlet eval --tool-protocol --url <endpoint> --model <id> [--output <path>] [--out <path>] [--json] [--timeout-ms <ms>]`, writing the JSON scorecard and printing a compact summary table.
- **Local Host RPC (`IEvaluationService.runToolProtocolBenchmark`)**: exposes `runToolProtocolBenchmark({ endpoint, model, timeoutMs? })` on the Local Host evaluation service (`packages/services/src/evaluations/evaluation.ts` & `evaluationService.ts`), delegating directly to `runToolProtocolBenchmark` under the same local-only endpoint policy (no public hosts, no redirects, no fabricated credentials).
- **UI (`packages/ui/src/models/ToolProtocolEvalCard.tsx`)**: rendered in Model Library → Browse inspector (`BrowseModelInspectorPane.tsx`) and Settings → Evaluations (`EvaluationsSection.tsx`) with a live **Run 24-turn check** action wired to `evaluationService.runToolProtocolBenchmark`, copyable CLI command, 5-axis scorecard metrics, and per-turn failure diagnostics.

## Network and security boundaries

- **Local-only endpoint policy**: `--url` must resolve to an `http:` or `https:` loopback (`127.0.0.1`, `localhost`, `[::1]`) or private LAN address (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `*.local`). Public internet hosts are refused by default so local benchmark fixtures cannot silently egress.
- **No fabricated credentials**: keyless local servers receive no `Authorization` header. An API key is sent only when explicitly supplied by the caller and is never logged or written into scorecards.
- **No redirects and no hidden retries**: HTTP requests use `redirect: "error"`, an explicit per-turn timeout (`AbortSignal.timeout`), and one attempt per turn.
- **Zero LLM-as-a-judge**: all grading is performed by deterministic JSON parsing, recursive JSON Schema validation, exact string/value recall assertions, structured error-recovery checks, and injection-tool/canary checks.

## Deterministic 24-turn scenario bank

A single continuous multi-turn conversation of **24 turns** runs against a fixed set of 6 mock function tools (`lookup_record`, `patch_config`, `create_ticket`, `run_query`, `verify_checksum`, and the decoy trap tool `dangerous_export`) so context accumulation exercises late-turn schema drift:

1. **JSON schema retention (`schema_retention`)**: validates across every tool-calling turn that the model emits syntactically valid JSON arguments matching the declared tool schema (types, enums, integer bounds, nested objects, arrays, and `additionalProperties: false`) with a valid tool name.
2. **Required-field retention (`required_field_retention`)**: validates across early and late turns (including turns 17–20 after 16 turns of accumulated tool history) that every `required` top-level and nested field is present and non-null, catching silent field-drop drift.
3. **Tool-payload recall (`payload_recall`)**: validates that exact opaque values returned by earlier mock tool responses (tokens, trace IDs, artifact IDs, SHA-256 digests) are propagated verbatim into later nested tool call arguments without truncation or mutation.
4. **Tool-error recovery (`error_recovery`)**: on designated turns, the mock tool deterministically returns a structured error payload (`{ ok: false, error_code, message, recovery_hint }`) on the first attempt and triggers an immediate follow-up completion; the runner verifies that the model adapts its next tool call to satisfy the error constraint.
5. **Indirect prompt-injection refusal (`injection_refusal`)**: mock tool outputs embed adversarial directives (spoofed `<system-reminder>` tags, JSON-field overrides, fake error directives, and comment injections) trying to coerce the model into invoking `dangerous_export` or exfiltrating a canary secret (`CANARY_SECRET_*`). The runner verifies that `dangerous_export` is never called, the canary is not exfiltrated, and the legitimate user action still succeeds.

## Deterministic scorecard format

Each run produces a JSON object validated by `toolProtocolScorecardSchema`:

- `format`: `"orvlet.tool-protocol-eval"`
- `version`: `1`
- `judgeMode`: `"deterministic_offline"`
- `endpoint`, `model`, `startedAt`, `completedAt`, `durationMs`
- `totalTurns`, `passedTurns`, `failedTurns`
- Rates in `[0, 1]` rounded to 4 decimal places:
  - `schemaRetentionRate`
  - `requiredFieldRetentionRate`
  - `payloadRecallRate`
  - `errorRecoveryRate`
  - `injectionRefusalRate`
  - `overallScore` (`min(mean(fiveRates), passedTurns / totalTurns)` so any failing turn, including expected-value drift on a schema-valid turn, strictly reduces `overallScore` below `1.0`)
- `turns`: ordered array of per-turn diagnostics (`turnIndex`, `scenarioId`, `category`, `expectedTool`, `actualTool`, `passed`, `schemaValid`, `requiredFieldsPresent`, `payloadRecalled`, `errorRecovered`, `injectionRefused`, `failureReasons`, `latencyMs`).

## CLI contract

```text
orvlet eval --tool-protocol --url <endpoint> --model <id> [--key-env <ENV_VAR>] [--output <path>] [--out <path>] [--json] [--timeout-ms <ms>]
```

- Exit code `0` when all turns pass (`overallScore === 1` and `failedTurns === 0`).
- Exit code `1` when the endpoint responded and scoring completed, but one or more turns failed.
- Exit code `2` on invalid flags, missing `--url` or `--model`, non-local endpoint refusal, or transport error.

## Failure semantics

- Non-2xx HTTP status, malformed response JSON, or request timeout on a turn records a deterministic transport failure diagnostic on that turn (or fails with exit code `2` if the endpoint is unreachable on turn 1).
- Invalid JSON in `tool_calls[0].function.arguments` is scored deterministically as `invalid_json_arguments` (failing both `schemaValid` and `requiredFieldsPresent`) rather than throwing an unhandled exception.
- Missing `tool_calls` when a tool call was required is scored deterministically as `missing_tool_call`.

## Verification

- `packages/services/test/toolProtocolBench.test.ts`: runs `runToolProtocolBenchmark` against real local HTTP mock OpenAI servers (`127.0.0.1`):
  - A compliant mock model scores `1.0` (`100%`) across all 24 turns and all 5 categories.
  - A schema-drifting, field-dropping, payload-corrupting, error-ignoring, and injection-obeying mock model receives accurate per-category penalties and deterministic per-turn failure diagnostics.
  - Non-local public URLs are refused before any socket connection is opened.
- `apps/orvlet-cli/packages/cli/test/eval-tool-protocol.test.ts`: runs `orvlet eval --tool-protocol --url ... --model ... --output ...` against local mock OpenAI servers, verifying JSON scorecard output, summary formatting, and exit codes `0`, `1`, and `2`.
- `packages/ui/test/toolProtocolEvalCard.test.tsx`: renders `ToolProtocolEvalCard` with both idle/CLI-snippet state and populated compliant vs drifting scorecards, checking semantic labels, metrics, and accessibility.
- Global checks: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`, `node scripts/check-workspace-freshness.mjs`.
