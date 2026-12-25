# A2UI action IDs and correlated responses (row 2514)

Extends "Data model and actions" in `specs/a2ui-surfaces.md`. Implementation:
`packages/shared/src/a2ui/actionCorrelation.ts`; wiring in `packages/ui/src/a2ui/A2uiParts.tsx`
(`A2uiButton`); draft text in `a2uiActionDraft` (`surfaces.ts`).

- Every rendered event action has an action ID `surfaceId/componentId/name` (each part URI-encoded),
  exposed as `data-a2ui-action-id`. Each press gets a call ID `<actionId>#<n>`.
- The follow-up draft gains `actionId:` and `callId:` lines. Nothing is sent without the user, as before.
- A response is the strict, runtime-validated (zod) object `{version: 1, actionId, callId, status: ok|error,
  result?: {string: string(<=500)}, error?}`. `correlateA2uiActionResponse` matches it to a pending call,
  answers each call once, and refuses invalid, unknown-call and action-mismatch responses.
- Test: `packages/shared/test/a2ui-action-correlation.test.ts` (round trip) and the updated draft assertions
  in `packages/ui/test/a2uiSurface.test.tsx`.

Transport: `AskUserQuestion` accepts an optional `a2ui` surface (a JSON string of A2UI messages). The pending
question call is the agent-visible interaction: the elicitation request's `schema` carries `toolName` and
`a2ui` (`product-projection-leaf-permission-events.ts`, `interaction-user-input.ts`), `ElicitationDialog`
renders the surface inside the question card, and pressing an action button answers the question with the
correlated response JSON. The model sees it as the tool result
`User has answered your questions: "<question>"="<response JSON>"`, so the running agent continues
immediately instead of waiting for the five-minute auto-continuation.

Verified 2026-11-04 in the source Electron app with a scripted loopback model
(`tests/fixtures/a2ui-action-response-real-app.row2514.mjs`, receipt
`docs/parity-workstreams/receipts/row2514-20261104-l23/`): the surface rendered in the question card, the
press returned `{version: 1, actionId: "booking/go/confirm_booking", callId: "booking/go/confirm_booking#1",
status: "ok", result}` as the AskUserQuestion tool result. Scripted model; no model-quality claim.

Surfaces drawn from a completed MCP tool result or an assistant fence still have no pending call at press
time; they keep the user-message follow-up draft above.
