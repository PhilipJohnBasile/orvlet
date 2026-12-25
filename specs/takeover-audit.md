# Per-action takeover and the replayable audit (row 2005)

At any approval point the user can **take control** of the agent's browser or computer-use step,
do it themselves, and **hand control back**; the agent continues where it stopped. Every action
decision — approve, deny, takeover, handback, replay — is recorded in order, so the run can be
replayed and a recorded decision can be replayed instead of asked again.

Takeover changes who acts, never what is allowed: while the user holds control the agent's steps are
held (not run, not silently approved), and every step still passes the ordinary approval surface
(`specs/tool-approvals.md`) whenever it is the agent's turn. There is no model here; a takeover does
not re-prompt, re-plan or re-solve anything.

## Control

- **Agent holds control** (the default). The agent's browser and computer-use steps reach the gate,
  are recorded when the user answers, and run after the approval.
- **The user takes control** at an approval point: the open approval stays pending for them, the
  agent's next steps are held with a reason ("You have control. … waits until you hand control
  back."), and nothing runs for them. Taking control twice changes nothing.
- **The user decides the open approval** while they hold control; the ordinary approval surface
  answers it and the audit records who decided. The panel shows the pending step and its tool, so
  the decision is made with the paused step in view; the panel itself applies no approval, and its
  own Approve/Deny pair (kept in the presentational component) is used only where a page passes a
  decision callback.
- **The user hands control back**: the pending approval is cleared, the agent resumes at the step it
  stopped on on the same request, and the ordinary approval flow continues. Handing back twice
  changes nothing.

## The replayable audit

Every decision is one entry, strictly ordered per task (`seq`), with `at`, `kind` (`approve`, `deny`,
`takeover`, `handback`, `replay`), the tool and step it was about, **who held control** (`heldBy`) and
a short note. Tool ids, subjects and notes are stored at most 500 characters; at most 500 entries are
kept per task and the oldest fall off.

- **Replay of a decision.** When the gate sees an approve or deny already recorded for the same tool
  and step, it reports it as `replayable` and says what was recorded; the approval surface offers
  "replay that decision or ask again" and never applies it silently. A replay is itself recorded.
- **Export.** The exported audit file (`orvlet-takeover-audit`, version 1) holds the ordered entries
  and nothing else — no transcripts, no screenshots, no page contents. The browser pane's **Export
  audit…** writes it to `<workspace>/.orvlet/takeover-audits/<taskId>.json`; **Replay audit…** opens
  that file and lists the decisions. Opening one for replay validates it: entries must carry
  increasing `seq`, a known `kind` and a known `heldBy`, or the file is refused with a reason.
- **Durability.** The Host also keeps each task's audit under its own data root
  (`takeover-audit/v1/<sha256(taskKey)>.json`, ordered entries only). A restart restores the
  records; control itself is never restored — the agent holds control after a restart.

## Ownership and interface

The Host owns the takeover session per task (`taskKey` = `task:<session id>`; session ids are unique
across workspaces, so a workspace path spelled differently by the renderer and the agent cannot split
one session); the runtime owns the agent's actions and passes each step through `gateStep`.

- `packages/shared/src/takeover-audit.ts` — the state machine, the audit model, the export and its
  validation (pure).
- `packages/services/src/takeover/takeoverService.ts` — the Host service: state, takeControl,
  handBack, recordUserDecision, gateStep, recordReplay, exportAudit, describeAudit, plus the product
  wiring points (`ensureLoaded`, `beginStep`, `noteApprovalRequest`, `resolveApproval`,
  `waitForHandback`, `onDidChange`). No model port.
- `packages/services/src/takeover/takeoverAuditStore.ts` — the durable audit files under the Host's
  data root.
- `packages/services/src/takeover/takeoverPanelService.ts` — the panel's RPC face: state, take
  control, hand back, save the export in the workspace, replay a saved export.
- `packages/ui/src/takeover/TakeoverPanel.tsx` and `useTakeoverPanel.ts` — the panel and its Host
  hook; `BrowserUseSidePaneContent` mounts it above the browser view of the current task.

**Runtime wiring (row 2005).** `packages/services/src/orvlet-agent/orvletAgentService.ts`:

- `interaction/takeoverGate` (before `permission.requested` is emitted) records the task's next step
  and, while the user holds control, answers only after handback: the held ask never becomes a
  pending or visible interaction, so nothing is shown for the agent's step until it is the agent's
  turn again.
- `interaction/requestPermission` for `mcp__node_repl__js`, `computer_use*` and `browser*` records
  the ask's options (`noteApprovalRequest`) and, while the user holds control, waits here too.
- `interaction/browserExecute` and `interaction/computerUseExecute` call `gateStep` before the step
  reaches Main. While the user holds control the request waits on `waitForHandback`; a handback
  resumes that same request. Nothing is asked of the user for a held step.
- `packages/services/src/orvlet-agent/orvletTaskServiceAdapter.ts` records the answer in
  `respondPermission`, so `heldBy` reflects who actually held control.

## Verification

`packages/services/test/takeoverAudit.row2005.test.ts` (scripted fakes: no model, no browser) proves
the control rules, the held gate, the replayable verdict, the ordered export and its validation, the
per-task isolation and the bounds. `packages/services/test/takeoverAudit.row2005.test.ts` also covers
the durable store (`takeover-audit/v1` files) with a real temporary directory.
`packages/ui/test/takeoverPanel.row2005.test.tsx` (DOM) proves the panel's two states, the open
approval's buttons, the export/replay controls and the audit list.

Real-app proof: `tests/fixtures/takeover-audit-real-app.row2005.mjs` (source-built app, scripted
loopback model, real `node_repl` browser cell on a loopback site) takes control at an approval point,
holds a real browser command, hands it back so it runs, saves the audit and replays the file.
Receipt: `docs/parity-workstreams/receipts/row2005-20261109-d-app/`.
