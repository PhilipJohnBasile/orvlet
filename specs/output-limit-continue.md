# Output-limit notice with Continue (row 2378)

## Goal

When a model reply stops because the model reached its maximum output tokens, the transcript shows a
notice ("The reply stopped at the model's output limit") with a one-click **Continue** action. The
reply never ends silently.

## Contract

- Provider finish reasons `length`, `max_tokens`, `max_output_tokens` and `model_length`
  (case-insensitive, `-` equals `_`) count as an output limit. `isOutputLimitFinish` in
  `@orvlet/shared/task-routing` is the single classifier; it is false for refusals and normal stops.
- The runtime appends a `timelineMarker` row with marker `{ type: "outputLimit", outputTokens? }` at the
  end of the truncated turn (`packages/shared/src/orvlet-protocol-v4/rows.ts`).
- The marker stays visible in the turn flow (it is not folded into the work cluster).
- **Continue** sends the fixed user message `Continue from where you stopped.` through the normal
  composer send path of the same session, so queueing, approvals and routing rules apply unchanged.
  The action is absent in read-only sessions. No hidden retry, no network call of its own.
- English only; no telemetry.

## Coverage

Schema and classifier: `packages/shared/test/output-limit.test.ts`. Notice visibility and wiring:
`packages/ui/test/outputLimitMarker.test.ts`.
