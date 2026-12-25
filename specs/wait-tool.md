# Dedicated Wait tool

The built-in `Wait` tool pauses the current agent tool call for `duration_ms` (integer, 1–60,000)
without starting a shell, reading files or making a network request. It is available in Full and
Compact prompt profiles; Minimal retains its existing small file/shell set. `Sleep` is a lookup
alias, while the provider sees one canonical tool. Background task completion still uses the
existing task notification/TaskOutput path. Persistent future work uses automations.

The existing tool executor owns admission, tool rules, trace and cancellation. Each call owns
one in-memory timer through a timer adapter. Concurrent calls share no mutable state. The tool
is read-only, low risk, and needs no approval by default; an explicit deny still wins. It cannot
change permissions, create a durable schedule, or wake a sleeping computer.

Input/output have runtime schemas. Successful output reports `requested_ms`, actual monotonic
`elapsed_ms` and `completed: true`; elapsed time can exceed the request when the event loop or
computer is suspended. Aborting the owning run clears the timer and listener immediately and
uses the ordinary tool-cancelled error path. Cancellation wins if it arrives before the handler
returns. Progress uses the existing tool-call event and trace identity. No timer survives process
exit, and an interrupted call is not automatically replayed or resumed after restart.

Verification covers invalid/oversized input, real elapsed timing, independent concurrent waits,
pre-cancellation, mid-wait cancellation, timer/listener cleanup, provider visibility and explicit
deny behavior through the executor. A real built-runtime call must finish and cancel through the
normal executor before the ledger is promoted. No model-generation quality claim follows from
these tool-runtime checks.

Built acceptance enters the public AgentRuntime constructor and its normal policy-bound executor,
then schedules and executes Wait through the runtime. It must not import or re-export the private
executor implementation. The unchanged real timer, cancellation and traced progress assertions
remain required. This provider-free fixture uses the existing in-memory event store; it makes no
model, persistent storage or installed-app claim.
