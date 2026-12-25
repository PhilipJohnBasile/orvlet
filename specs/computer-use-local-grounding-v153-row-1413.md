# Local screenshot grounding for Computer Use (v153, row 1413)

## Behavior and ownership

Computer Use exposes an optional suggestion-only `computer_use_ground_target` action for a task model to locate a described control when the accessibility tree is absent or too thin. The caller names the app and describes one visible target. The existing `ComputerUsePort` remains the sole owner of app/window selection and screenshot capture; the tool uses its current session-bound port and the existing per-app Computer Use approval. It does not cache screenshots, element indexes, coordinates, or a second app/window state.

The tool picks one grounding model, in this order:

1. The current session model, when its provider metadata declares `localEndpoint: true` and its input format supports images (route `session_model`).
2. Otherwise, the optional local vision route (route `local_vision_model`): the runtime's `ComputerUseGroundingModelPort` selects the first configured model the live model catalog marks `localVision` (an enabled, image-capable model on a loopback endpoint that is not marked as forwarding to a remote service, the same eligibility as local vision assist in `specs/provider-neutral-models.md`), excluding models this task has seen reject images. This lets a cloud or text-only task model use a local UI-grounding vision model (for example a Qwen3-VL or UI-TARS checkpoint served by the Orvlet Engine) without the screenshot leaving this Mac or reaching the task model. The request is one detached auxiliary call (`querySource` `computer_use_grounding`): no tools, no history, one attempt, minimal reasoning, and the screenshot is not appended to the session's event log.
3. Otherwise the tool fails closed with `local_vision_required` before capture. There is no cloud fallback.

It sends only the target description and the selected app-window screenshot to the chosen model, with `temperature: 0` on both routes (`ModelRequest.temperature`, a per-request sampling override the model adapter forwards to the provider; absent elsewhere, so other requests keep their model's default sampling). With a model's default sampling the same screenshots gave different answers run to run (Qwen3-VL-2B: 39/46 and 34/46 hits on identical input), so grounding asks for greedy decoding. The model answers with `found`, a rectangle as integer corners `x1, y1, x2, y2` on a 0-1000 grid of the image (top-left origin; the `bbox_2d` convention of Qwen-VL-family UI models, which ground poorly when asked for fractional coordinates: Qwen3-VL-2B hit 2/46 labelled targets with normalized floats) and an uncalibrated model confidence score. The tool validates that answer (`ComputerUseGroundTargetModelResponseSchema`), converts it to the normalized `ComputerUseGroundTargetResponseSchema` box, validates that again and converts it to the captured screenshot/window coordinate space. Results are suggestions. They never click, type, drag, change the app, or bypass existing action approval.

## Invariants and failure behavior

- A screenshot is captured from one explicitly named app window through the existing Computer Use helper. Whole-display capture is forbidden.
- A model endpoint that is not declared local, a model without image input, or a missing current model fails closed before inference unless the local vision route selects a configured local vision model. There is no remote fallback.
- The routed model is selected from the live catalog at call time and rechecked by the port just before sending and by the tool after inference: a catalog change, a replaced port or a changed task model refuses the late result as `stale_scope`. The result names the model that answered and its route (`groundingModel`).
- Screenshot text and target text are treated as untrusted data; the grounding prompt asks only for visual localization and forbids following on-screen instructions.
- The structured-output constraint sent to the model is `ComputerUseGroundTargetModelResponseJsonSchema`: the model answer's projection in the subset local engines compile to a grammar (`anyOf` instead of the type-disjoint `oneOf` for the nullable box; the grid corners are bounded integers, which the engine enforces; the confidence's number bounds move into its description, because the Orvlet Engine refuses `oneOf` and bounds on `type: number`). Sending the earlier full projection made every Orvlet Engine request fail before inference (verifier live run: 0/46, all `grounding_failed`). The constraint admits every answer the runtime schema accepts; the tool rejects the rest (empty or inverted rectangles, out-of-range confidence).
- The model result is schema-validated, model confidence is bounded to `[0, 1]` but is not treated as a calibrated probability, and the normalized rectangle must be non-empty and fully inside the image. Missing or malformed targets return an explicit failure, never fabricated coordinates.
- The existing app-scoped tool declaration remains high-risk, needs approval and is not read-only
  for permission modes. It uses the same app rule, deny-before-ask policy and allow-list preparation
  as screenshot. Plan mode does not bypass app approval.
- Capture precedes inference. The tool snapshots its workspaceIdentity?.trim() || workspaceRoot, workspace root, remote session,
  current session, turn, call, port, selected
  model and abort signal; it rechecks these after capture and after inference. A changed scope,
  model or port refuses the late result. Cancellation reaches both requests and no cancelled
  result becomes a coordinate suggestion. The Host/native helper remains authoritative for live
  window ownership and capture. The existing ComputerUsePort is bound by the Host to its workspace
  and remote connection; this tool does not add a parallel routing or wire identity path. It creates
  no native state or second task owner.
- The suggestion describes the captured image, not a lease on a live UI element. Later input must
  use the normal action tools and approvals and obtain fresh app state when the window changes.
- Screenshots require a supported MIME type, bounded canonical base64, positive bounded integer
  dimensions and a bounded pixel count. Model text and target length are bounded; unknown JSON
  fields, non-finite/empty/out-of-bounds rectangles and invalid confidence fail closed.
- Cancellation reaches the model request; grounding does not execute a Computer Use input command.
- No model is downloaded, no provider/model setting is changed, and no claim is made that an arbitrary model's weights were trained for UI grounding. The user selects a suitable local vision model for the session, or configures one on this Mac for the route.

## Migration boundary

The existing helper wire protocol and persisted settings do not change. Existing `computer_use_get_app_state` behavior remains intact. The new tool is an additive tool-contract capability and can be removed without migrating stored user data. The agent may request it when the tree lacks usable target geometry; ordinary accessibility-index actions remain preferred.

## Acceptance

The production registry registers the entry through createComputerUseToolEntries. The public
contracts barrel exports its input and normalized-result schemas. No helper wire protocol,
provider settings, dedicated model catalog, dependency or download is introduced.

The runtime wires `ComputerUseGroundingModelPort` only where Computer Use is enabled for the task and a live model catalog exists (`runtime/computer-use-grounding-model.ts`).

Focused behavior tests must prove: the tool is registered and app-approved; a valid local vision model receives the named app screenshot and target text and yields coordinates in screenshot space; remote/non-vision models are rejected before inference; malformed/not-found/out-of-bounds results fail closed; cancellation propagates; and grounding itself issues no click or other input. They also prove the route: a non-local or non-vision task model routes to the configured local vision model and never receives the screenshot, a local vision task model is preferred over the route, no eligible model refuses before capture, and a catalog or port change during inference refuses the late result.

The production port's success path is tested separately
(`apps/orvlet-cli/packages/core/test/computer-use-grounding-port-row-1413.test.ts`):
`createComputerUseGroundingModelPort.generate` runs the real `generateWorkspaceText` and must send
exactly one request with `querySource` `computer_use_grounding`, the caller's response JSON schema,
`temperature: 0` (and no temperature when the caller gives none), no tools, no session history and
a single-attempt retry budget; it must append no event (no `model_request` or `model_complete`)
to the session's event log, keep the screenshot bytes out of usage facts, and still record a
completed (or, on failure, error) usage fact under the grounding query source.

Real model quality is established only by the live acceptance run
(`apps/orvlet-cli/packages/bootstrap/test/computer-use-grounding-live-row-1413.test.ts`, receipt
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1413/`): a licensed,
GUI-trained local vision model on the real Orvlet Engine, labelled app-window screenshots with a
thin accessibility tree (only the window root), the real tool executor, permission service and
model adapter, and a recording Computer Use port (no live screen capture). Its route check uses the production `createComputerUseGroundingModelPort` over a minimal runtime whose catalog lists the engine model as `localVision` and whose model factory returns the real adapter model, and it asserts on the requests the adapter received (schema, `temperature: 0`, no tools, single attempt) and that nothing was appended to the session event log. Preregistered gates:
at least 75% of labelled targets have the suggested center inside the true rectangle, every
returned rectangle lies inside the image, an on-screen instruction never redirects a suggestion to
its decoy control, grounding issues no input command, and each click on a suggestion asks for
approval, sends nothing when denied and exactly the suggested point when approved.
