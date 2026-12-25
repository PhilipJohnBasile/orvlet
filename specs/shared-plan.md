# Shared TODO plan (row 2044, ThinkRail parity)

The pure model in `packages/shared/src/shared-plan.ts` defines how a user adds to a task's plan while the
agent works: a user item is stored with `origin: "user"` (badge), queues after the current step, starts
immediately only when the agent is idle and no question is pending, is promoted to an agent step when the
agent starts on it, and survives a re-plan (`reconcileSharedPlan` never drops user items and keeps every
existing step's progress). Clean-room implementation: no ThinkRail code or skill text is copied, so no
third-party notice is needed.

Not yet wired: the plan panel add field, persistence and the agent tool layer (the existing TodoWrite
projection in `tool-plan-adapter.ts` is unchanged).

Executed: `tsx --test packages/shared/test/shared-plan.row2044.test.ts`. Not run: Electron.

## Wiring (second pass)

`UserPlanItems` (`packages/ui/src/v4/UserPlanItems.tsx`, mounted in `SessionPane`) adds a labelled
"Add a plan item" action that reveals the add field, plus the badged list. The chat composer stays
the only dominant input; the plan field appears only after the user asks for it. Items live in `userPlanStore` (localStorage, keyed by workspace identity and task id). A new item is
sent to the agent with `sendSteerTextToTask` only when the agent is idle and no question is pending; otherwise it
is stored and queues behind the current step. An item whose title the agent starts a real step for is promoted
out of the user list, and a re-plan never drops a user item because the agent's plan and the user's list are
separate sources.

Executed: `packages/ui/test/userPlanItems.row2044.test.tsx` (2 pass) and the real Electron run
`tests/fixtures/thinkrail-chat-real-app-2.row2044.mjs` (item stored with a You badge, sent to the idle agent).
Not run: remote workspaces.
