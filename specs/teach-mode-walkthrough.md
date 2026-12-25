# Teach mode walkthrough

Built as Computer Use teach mode: see "Teach mode (highlight)" in `specs/computer-use.md`. The
agent owns the lesson sequence; Main owns only the displayed outline. Teach one user-performed step
at a time:

1. Read the target app's current state and choose one visible control for the next step.
2. Call `computer_use_highlight` with a short instruction for that step. It never sends input.
3. Call `computer_use_wait` while the user acts, then read the app with
   `computer_use_get_app_state`. Do not present or highlight the next step until the current step
   is visibly confirmed in the app state. If it is incomplete or unclear, say what remains and keep
   teaching the current step; refresh its highlight when needed. If completion cannot be observed,
   ask the user to confirm instead of guessing.
4. Continue only after confirmation, and finish by summarizing the completed steps.

The highlight lasts 60 seconds when `seconds` is omitted; an explicit duration remains 2–60
seconds. The agent can refresh the same current step if the user needs more time. The overlay is
click-through and non-focusable. `clear: true`, another highlight, the timer, or Stop Computer Use
removes it. Stop also interrupts the current Computer Use turn.

No lesson catalog or second step-state owner is used: progression stays within the current agent
turn and the ordinary `computer_use_get_app_state`, `computer_use_highlight`, and
`computer_use_wait` calls. App approval and forbidden-app policy are unchanged.

The focused integration test covers duration defaults, model-facing checkpoint instructions,
approval, the Main helper/overlay route, and safe overlay rendering. Real-helper and real-app
acceptance against a disposable AppKit window (`tests/computer-use-real-teach.test.ts`,
`scripts/verify-computer-use-teach-real-app.mjs`; see `specs/computer-use.md`, "Teach mode") run
when Accessibility is already granted to the running process; they never request it. A walkthrough
with a real local model in Apple's TextEdit runs through
`scripts/verify-computer-use-teach-textedit-real-model.mjs` (the person is simulated by pressing
the outlined TextEdit control through TextEdit's own Accessibility; `ORVLET_TEACH_OWNER=1` leaves
every step to a person at the Mac). Receipt:
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row778/README.md`.
