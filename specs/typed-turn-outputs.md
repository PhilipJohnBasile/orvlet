# Typed Structured Turn Outputs

## Overview

Any Orvlet turn — whether started from the desktop UI/service layer, a scheduled task, `orvlet thread start` / `orvlet thread send`, or `orvlet mcp serve` (`start_task` / `send_task`) — can carry a caller-supplied JSON Schema (`outputSchema`) describing a structured JSON result the agent must submit before finishing.

When a turn carries an `outputSchema`:

1. Orvlet validates the schema before starting the turn (object JSON Schema, Draft 7 / 2020-12, at most 32 KB UTF-8, never paired with local or provider control commands).
2. Orvlet automatically injects per-turn instructions telling the agent to call the built-in `submit_output` tool with a JSON string matching the exact schema before finishing.
3. Orvlet offers the `submit_output` tool for that turn (and withholds it on turns that do not request structured output).
4. When the agent calls `submit_output`, Orvlet strictly validates the submitted JSON payload (at most 200 KB UTF-8) against the turn's schema. Invalid payloads fail with exact, actionable field-level diagnostics so the agent can immediately self-correct and resubmit within the same turn.
5. Validated outputs are persisted on the turn's run record (`AiRunRecord`), emitted on `TurnComplete`, projected onto the conversation snapshot / turn header, and surfaced cleanly in `orvlet thread start --wait --json`, `orvlet thread send --wait --json`, `orvlet thread show [--json]`, and MCP `get_task`.
6. When the latest run fails or stops with an error, `orvlet thread show`, `orvlet thread start --wait`, `orvlet thread send --wait`, and MCP `get_task` also surface `latestRunFailureReason` (`latest_run_failure_reason` in MCP) so callers can diagnose failures without guessing.

## Ownership and Boundaries

- **Single state owner (`AgentRuntime` / Local Host)**: The session's `AgentRuntime` in the window's Local Host owns the active turn's `outputSchema` and validated submitted `output` value (scoped to `turnId`).
- **Durable persistence**:
  - `AiRunRecord` (`ai_run` session entry in `sessionStore`) stores `outputSchema` when the run opens, `output` as soon as `submit_output` accepts a payload, and `failureReason` when a run fails.
  - `TurnComplete` emits `output` when submitted.
  - The v4 projection (`TurnHeaderRow.structuredOutput`) and transcript hydration (from `AssistantMessageInfo.structured` / `TurnComplete`) project the latest turn's structured output without introducing a second state owner.
  - `latestRunFailureReason` is projected from `ConversationSnapshot.control.lastError` (falling back to interruption failure detail when applicable) when the latest turn failed or stopped with an error.
- **Main process (`mcpBridge`)**: Validates bridge request schemas, shows user confirmation sheets (noting that a JSON Schema is attached), and relays requests to the owning window renderer. Main never owns task or run state.
- **CLI (`orvlet thread`) & MCP server (`orvlet mcp serve`)**: Validate `--output-schema` / `output_schema` locally before crossing the bridge, hold no task state, and emit structured `output` and `latestRunFailureReason` cleanly.
- **Workspace identity**: Every route continues to key workspaces by `workspaceIdentity?.trim() || workspacePath` and propagates `remoteSessionId` untouched.

## Schema Contract and Limits

Shared single-source validation lives in `@orvlet/shared/run-output` and is re-exported by `@orvlet/core` (`runOutput.ts`):

- **Schema size cap**: `RUN_OUTPUT_MAX_SCHEMA_BYTES = 32 * 1024` (32,768 UTF-8 bytes) measured on `JSON.stringify(schema)`.
- **Payload size cap**: `RUN_OUTPUT_MAX_PAYLOAD_BYTES = 200 * 1024` (204,800 UTF-8 bytes) measured on the raw `json` string passed to `submit_output`.
- **Schema validity**:
  - Must be a plain JSON object (not `null`, array, or primitive).
  - Must be valid JSON Schema Draft 7 or Draft 2020-12: valid `type` values, valid keyword types (`properties`, `required`, `additionalProperties`, `unevaluatedProperties`, `items`, `prefixItems`, `additionalItems`, `enum`, `const`, `oneOf`, `anyOf`, `allOf`, `not`, `if`/`then`/`else`, `$defs`/`definitions`, local `$ref` JSON Pointers without unguarded direct cycles, string `minLength`/`maxLength`/`pattern` with valid RegExp, numeric `minimum`/`maximum`/`exclusiveMinimum`/`exclusiveMaximum`/`multipleOf`, array `minItems`/`maxItems`/`uniqueItems`, object `minProperties`/`maxProperties`/`propertyNames`).
- **Control command rejection**: Attaching `outputSchema` to an empty message or a local/provider control command (`/compact`, `/rewind`, `/reload`, `/reset-cache`, `/cd`, `/decide`, `/classify`, `/logout`, `/goal`, or private `!!` shell commands) is rejected before a turn starts.

## Automatic Prompt Instruction Injection

When a regular turn has an `outputSchema`, `AgentRuntime` injects a per-request system reminder (`structured_output`, `current_turn`, `per_current_turn`, provider-visible, never persisted as a user bubble) containing:

- A clear instruction that a program reads the structured result of this turn.
- The exact instruction to call the `submit_output` tool with `{ "json": "<JSON string>" }` matching the serialized JSON Schema before finishing the turn.
- Notice that if `submit_output` rejects the payload, the tool error lists exact field paths and issues so the agent must fix them and call `submit_output` again.

## `submit_output` Tool Contract and Strict Validation

- **Tool name**: `submit_output` (`SUBMIT_OUTPUT_TOOL_NAME`, contract in `apps/orvlet-cli/packages/contracts/src/tools/submit-output.ts`).
- **Input schema**: `{ json: string }` (required string, at most 200 KB UTF-8).
- **Output schema**: `{ status: "accepted", runId: string }`.
- **Visibility**:
  - Offered to the model **only** on turns with an active `outputSchema`.
  - When active on a turn, `submit_output` is always loaded directly (never stripped by prompt profiles such as `compact`/`minimal`/coding-agent/bash-only, never deferred behind `ToolSearch`, and never removed by read-only profiles or plan mode).
  - If invoked on a turn without an `outputSchema`, the handler fails cleanly with `"This turn was not asked for a structured output. Reply in your message instead."`.
- **Strict validation behavior**:
  - Checks UTF-8 byte length ≤ 200 KB.
  - Parses `json` with `JSON.parse`; syntax errors return a concise parse diagnostic.
  - Validates the parsed JSON value against the turn's JSON Schema:
    - Strict type checking (`integer` rejects non-integer numbers; `number` rejects `NaN`/`Infinity`; `object` rejects arrays and `null`).
    - `properties` & `required`: reports every missing required property with its exact path (e.g., `$.summary: missing required property "summary"`).
    - `additionalProperties: false` & `unevaluatedProperties: false`: rejects every excess property with its exact path (e.g., `$.extra: unexpected property "extra" is not allowed`).
    - `additionalProperties: <schema>`: validates excess property values against the sub-schema.
    - `items`, `prefixItems`, `additionalItems`, `minItems`, `maxItems`, `uniqueItems`, `contains`.
    - `enum` and `const` using deep JSON structural equality.
    - `oneOf` (must match exactly one branch), `anyOf` (must match at least one branch), `allOf`, `not`, `if`/`then`/`else`.
    - Local `$ref` resolution against `#/$defs/...`, `#/definitions/...`, and `#`.
    - Numeric (`minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`) and string (`minLength`, `maxLength`, `pattern`) constraints.
  - Returns up to 25 actionable path-qualified errors formatted as a bulleted diagnostic list so the model can immediately fix every issue and resubmit.
- **Resubmission**: Calling `submit_output` again with a valid payload during the same turn replaces the turn's accepted structured output and updates `AiRunRecord`.

## Permission Invariant

`submit_output` declares:

- `readOnly: true`
- `destructive: false`
- `needsApproval: false`
- `riskLevel: "low"`
- `sideEffectScope: "session"`
- `allowedInPlanMode: true`
- `alwaysLoad: true`

Because `submit_output` only writes to the caller's own turn result record and never mutates workspace files, runs commands, or touches external systems, it is permitted without approval prompts in **read-only profiles**, **plan mode**, **Ask before changes (`build`)**, **Edit automatically**, **Yolo**, and **Turbo** modes.

## Callers and Wire Surfaces

### UI, Services, and Scheduled Tasks

- V4 protocol `createSession` (`firstInput.outputSchema`) and `sendText` (`payload.outputSchema`) carry an optional validated `outputSchema`.
- In desktop Composer Options, **Output schema** opens a JSON editor. Apply validates the schema using the shared contract and stages a removable chip on the current composer. The schema travels with the normal first message or follow-up, including queued turns and plan mode. The composer clears the submitted schema after acceptance and retains it when submission is refused or fails. A staged send waiting on attachment uploads freezes the schema. A local control command, external-agent turn, peer delegation or multi-model fan-out cannot consume the schema.
- The Schedule Editor accepts an optional **Output schema**. An empty field removes a saved schema. The automation repository owns the saved schema, validates it on writes, and stores it separately from the prompt in a nullable column. Earlier schedules have no schema. For stable context delivery, the reservation freezes the stored schema in the durable operation. Ordinary task delivery passes the stored schema to each project's turn. Runner schedules use a separate execution interface that does not expose the Orvlet turn tool, so they refuse schema authoring.
- `IOrvletTaskService.sendPrompt` accepts optional `outputSchema` in its options and forwards it in the V4 `sendText` command.
- `ScheduledRunOperation` accepts optional `outputSchema`, which `admitScheduledPrompt` forwards in its V4 `sendText` command.

### Local MCP Bridge (`packages/shared/src/mcp-bridge.ts`)

- `MCP_BRIDGE_MAX_LINE_BYTES` is increased from 64 KiB to `128 * 1024` (128 KiB) so a maximum-size prompt (20,000 characters) plus a 32 KB `outputSchema` fits comfortably within one request line while remaining strictly bounded.
- `tasks.start` and `tasks.send` accept optional `outputSchema` (validated via `outputSchemaProblem`).
- `tasks.read` (`McpBridgeTaskDetail`) includes optional `output` (the latest turn's accepted structured output, bounded to the payload cap) and optional `latestRunFailureReason` (bounded to 1,000 characters). Paired mobile `RemoteTaskDetail` remains unchanged.
- Main's confirmation sheets for `tasks.start` and `tasks.send` indicate when a JSON Schema is attached.

### CLI (`orvlet thread`)

- `orvlet thread start --output-schema <file|json>`
- `orvlet thread send <task-id> --output-schema <file|json>`
  - If the value starts with `{` (after trimming), it is parsed as inline JSON; otherwise it is read as a UTF-8 JSON file path.
  - Invalid JSON, non-object schemas, schemas exceeding 32 KB, or invalid JSON Schemas exit with code 1 and a clear error before calling the bridge.
- `orvlet thread start --wait --json` and `orvlet thread send --wait --json`:
  - On `done`: emits `{ "taskId": "...", "status": "done", "output": ... }` (`output` included whenever the turn submitted structured output).
  - On `failed` or `stopped`: emits `{ "taskId": "...", "status": "...", "latestRunFailureReason": "..." }` when a failure reason is present; text mode prints `Error: <reason>`.
- `orvlet thread show <task-id> [--json]`:
  - `--json` emits the task detail including `output` and `latestRunFailureReason` when present.
  - Text mode prints `Error: <latestRunFailureReason>` when present and an `Output:` section with pretty-printed JSON when `output` is present.

### MCP Server (`orvlet mcp serve`)

- `start_task`: accepts optional `output_schema` (JSON Schema object, ≤ 32 KB) and forwards it to `tasks.start`.
- `send_task`: accepts `{ task_id, text, output_schema? }` and calls `tasks.send` (requiring user confirmation in Orvlet's confirmation sheet, matching `tasks.start`).
- `get_task`: returns `output` when present and `latest_run_failure_reason` when present.

## Verification Plan

- Unit tests for `runOutput.ts`:
  - Rejects >32 KB schema, non-object schema, invalid JSON Schema keywords/regex/refs, and control commands.
  - Rejects >200 KB payload and invalid JSON syntax.
  - Validates `type`, `integer`, `properties`, `required`, `additionalProperties: false` / excess properties, `unevaluatedProperties: false`, `items`/`prefixItems`, `enum`, `const`, `oneOf`/`anyOf`/`allOf`/`not`, `if`/`then`/`else`, `$defs`/`$ref`, and nested path diagnostics.
- Runtime integration tests (`AgentRuntime`):
  - End-to-end turn with scripted fake model: automatic schema instruction injection, `submit_output` offered only on turns with `outputSchema`, first call fails with missing required field & excess property diagnostics, model self-corrects and resubmits, output accepted and persisted on `AiRunRecord`, `TurnComplete`, and `TurnResult.output`.
  - Permission checks: `submit_output` allowed without prompt in `plan` mode, read-only profile, and Ask (`build`) mode.
- CLI tests (`thread-command.test.ts`):
  - `--output-schema` from file and inline JSON, >32 KB rejection, `--wait --json` emitting `output` and `latestRunFailureReason`, `thread show` text and `--json` formatting.
- MCP server tests (`mcp-serve.test.ts`) and MCP bridge tests (`mcp-bridge-server.test.ts`):
  - `start_task` with `output_schema`, `send_task` with/without `output_schema`, `get_task` returning `output` and `latest_run_failure_reason`, confirmation sheet note, and bridge schema validation.
- Repo checks: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`.

## Draft-conditioned JSON decoding

OpenAI chat completions default to `constrained_mode: "direct"`. The optional
`constrained_mode: "draft-conditioned"` (runtime `constrainedMode`) requests a private semantic draft
before a JSON object or JSON-schema answer. `draft_max_tokens` defaults to 128 and accepts integers
from 1 through 1024. The native serial MLX route owns one cache and one model state for both phases.
It reserves space for the answer and a fixed transition cue before sizing the draft. The draft stops
at its budget, EOS, or a complete transition marker. The transition is evaluated against the live
prefix, then the existing structured-output grammar constrains each answer token. The server only
publishes the completed, schema-validated JSON. Unsupported request or backend combinations fail
explicitly. The optional usage fields are `dccdDraftTokens`, `dccdConstrainedTokens`, and
`dccdKvPrefixReused`. This mode does not change the typed-turn tool contract.

Research: [Draft-Conditioned Constrained Decoding](https://arxiv.org/abs/2603.03305).
