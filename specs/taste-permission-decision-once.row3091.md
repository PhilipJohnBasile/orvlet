# Permission decision learning admission (row 3091)

This narrows the accept/reject capture point in [taste-profile.md](taste-profile.md).
Four logical decisions must produce four signals, including one unit against the features of
one rejected proposal. Repeated activation of an unresolved panel must not add learning.

## Ownership and existing path

`V4InteractionDialogs` owns admission of permission responses through its existing
`permissionResponseFlight` ref. `PermissionDialog` owns selection, feedback, workflow full-access
mapping, keyboard arming and user verification; it submits the resulting option without recording
a signal. The controller records through `useRecordTasteSignal`, the existing settings port,
only after a newly accepted response. No Main/task state, second accepted queue, global cache,
service, persistence schema or protocol is introduced.

Only the dialog's existing `respondWithOption` path marks a submission as learning eligible.
Edited-scope saves and feedback-only submission preserve their previous no-learning behavior.
Acceptance means the user's decision was delivered to the broker; it does not prove the action
executed or passed later digest/tool checks.

Source audit at authoring found the production `PermissionDialog` mount only in
`V4InteractionDialogs`; remaining direct mounts are rendering/interaction tests. The historical
legacy request shape is produced by `pendingPermissionToLegacyRequest`, not a separate production
permission-response consumer. Preserve that adapter's tool-input extraction and option kinds.

The renderer implementation files belong to the existing unmanaged `ui` module.
`useResolveInteraction` extracts the existing generic command path to keep the controller
within its line limit; it owns no permission state. The runtime handler belongs to the existing
unmanaged `orvlet-cli` module and uses its existing gateway noop error. Reused context evidence:
`docs/parity-workstreams/receipts/row3138-current-implementation-20261107/frozen/row3138-architecture-context.log`.
`architecture-policy.yaml` still declares `packages/ui/src` as that module's root. Existing public
shared protocol and taste exports and renderer hooks remain the cross-module interfaces.

## Event order and identity

1. The dialog resolves the chosen option, decision note, workflow full-access mapping and editable
   approval scope exactly as before. Verification false/cancel submits nothing.
2. The controller compares the callback's captured route/request generation with its current
   mounted generation before any command or learning. Route identity includes normalized workspace
   identity (`workspaceIdentity?.trim() || workspacePath`), workspace path, session ID and remote
   session ID. Request identity includes interaction ID and the exact permission payload, including
   action digest, tool input, options and response mapping. Replacing any of these invalidates old
   callbacks even when the interaction ID is reused. Compare the supplied request ID explicitly.
   A route that leaves and later returns receives a new generation; unmount invalidates callbacks.
   A missing snapshot is a delivery gap, not authoritative removal: keep the flight but disable
   admission until a current snapshot returns. Transport function replacement invalidates old
   verification callbacks without reopening an existing terminal flight.
3. Claim the existing flight synchronously before awaiting `resolveInteraction`. The flight stores
   that generation/attempt identity. Repeated pointer, keyboard or late verification callbacks for
   the same generation cannot dispatch another command while the flight exists.
4. Preserve the raw command acknowledgement in the existing resolution path. Other elicitation
   consumers retain their current accepted/duplicate/noop success interpretation. Permission
   learning requires raw `accepted`; `duplicate` and `noop` are terminal successes without learning,
   because neither proves this attempt newly accepted the decision. Rejected or failed transport
   results release the current flight for an explicit retry and produce no learning.
5. After acknowledgement, the admitted attempt records its captured eligible proposal and option
   kind once on raw accepted, including after pending removal, navigation, lease replacement or
   unmount. The taste profile is global, and the captured decision was already admitted and delivered;
   it has no newer panel to contaminate. Change response UI only if this attempt is
   still the current flight and visible request generation; an old acknowledgement must never clear
   or alter a newer panel/flight. Keep successful flight state until authoritative pending removal
   or replacement; an acknowledgement alone does not reopen the old rendered request.

Late successful verification for a replaced request, changed digest/input, another route or an
unmounted surface cannot submit. An old acknowledgement cannot alter a newer panel. Desktop and optional web use the same renderer admission boundary; no replay queue or
mobile delivery behavior changes.

## Failure and migration limits

Recording is fire-and-forget and nonblocking. A recording failure never reopens the approval or
resends its command. Paused profiles still suppress recording at the existing settings hook.
Only feature counts persist; proposed code and paths remain transient. This is per-mount
renderer admission, not durable exactly-once learning across crashes, replay or multiple windows.
No historical overcounts are rewritten. Admission is per mounted controller lifetime, not durable
across remounts. The separate settings get/update lost-update race remains
outside this repair and requires a future atomic transition at the Host settings owner.

## Required evidence

Use the actual controller/dialog and settings hooks with deferred command/verification ports.
Retain a failing pre-fix duplicate-activation test before implementing the change, then prove:

- Two rapid Reject activations send one command and learn once after `accepted`; none before it.
- Repeated pointer and keyboard input while awaiting an acknowledgement and while the successful
  pending snapshot remains rendered send/learn nothing further. A new request can learn once.
- Rejected/failed sends learn nothing; an explicit successful retry learns once. `duplicate` and
  `noop` learn nothing. Recording failure does not resend or block successful settlement.
- Verification false/cancel, old request/digest/input/route generation and unmount submit and learn
  nothing; valid deferred verification submits and learns once.
- Option ID, free text, approval scope, action digest, full-access mapping and shortcut restrictions
  retain their existing semantics. Paused profile stays unchanged; stored values contain no code/path.

Root separately owns the actual-app fixture correction: focus the exact option, await selection,
then click once and await authoritative settlement before reading final counts. Preserve the failed
attempt1 receipt and its observed five-signal profile. The corrected aggregate remains four signals,
three single-quote supports, one double-quote rejection and absent rejected target file.

Run targeted regressions and required repository checks only after root grants execution ownership;
report executed checks independently from real Electron/model/offline coverage.

## Runtime acknowledgement dependency

The existing `interaction-background` handler must throw the existing `V4CommandNoopError` when
the registry reports no delivery. Missing/answered/cancelled requests yield `proto.alreadyResolved`,
including the full-access false path. If the registry still has the request (a Full access grant is
in progress), return noop with `proto.interactionPending`; the permission UI releases that attempt
for explicit retry rather than retaining a terminal hold. Noop never learns.

The gateway's existing admission and command-ID deduplication remain authoritative: first delivered
command is accepted, repeat command ID is duplicate, another command for an answered request is
noop. Existing bool consumers treat noop as terminal success. Voice accepts only delivered accepted
decisions, so a late answer now reaches its existing "already answered" response. An older remote
Host may retain its previous accepted-for-undelivered semantics; this repair's newly delivered
guarantee requires the corrected Host handler.
