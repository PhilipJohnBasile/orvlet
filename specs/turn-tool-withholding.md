# Per-turn tool withholding (row 2519)

For one turn the user or a policy removes chosen tools from the set offered to the model, and the
turn's request inspector lists which tools were withheld and why.

## User control

- `/withhold Read, Grep` in the composer sets the tools the next message withholds; the command is
  local (nothing is sent) and the composer shows a **Withheld next turn: …** chip. `/withhold *`
  (or the inline **Hide tools next turn** toggle inside the composer's Context Breakdown popover)
  withholds all tool schemas for the next turn to reclaim context budget on small-window local
  models. `/withhold clear` (or the chip's ×) removes the list. The list is consumed by the next
  send, so the turn after it offers the tools again.
- **Inline Context Rescue (composer meter & breakdown popover).** When a small-window model
  (`<= 16K`) is under context pressure (`>= 60%`), the composer offers:
  1. One-click larger-window escalation (`>= 2x` context window), checking enabled same-provider
     siblings first and then enabled cross-provider models. While **Work offline** is enabled, only
     local/loopback larger-window models are suggested; cloud models (including Apple PCC 32K) are
     never suggested offline.
  2. Inline one-click **Hide tools next turn** / **Restore tools** control inside the Context
     Breakdown popover on the `Tool schemas` row when tool schemas are active or withheld.
  3. Inline **Enable Apple PCC (32K)** action inside the Context Breakdown popover when on an
     on-device Apple Foundation Model (`<= 16K`), `Work offline` is off, and
     `apple-private-cloud-compute` is present on the provider but not yet enabled.
- The composer's `/` menu lists `/withhold`; a CLI or custom command with that name wins.
- Attachments are not accepted with the command, and an unknown name is refused with a readable
  error instead of being dropped silently. Names are exact; the runtime denylist matches exact
  names.

## Request and inspector

- The names travel with the message as `toolDisallowlist` on `sendText` (and on `createSession`'s
  first input), through CommandInbox admission into the turn's `toolDisallowlist`.
- The turn loop builds the offered set without those tools (and hides them from tool search). The
  registered list is read before that hidden list is applied, so the report names the tools the turn
  removed rather than the ones left. Each withheld tool carries its first matching reason: the
  turn's own list (“Withheld for this turn.”), a connector turned off for the task, a skill loaded in
  the turn, or the automation task-definition limit.
- That report rides the model invocation context into the last-model-request capture, so the
  inspector's redacted record carries `withheldTools` and the dialog shows a **Withheld tools**
  section. The request body itself never contains the withheld tool.
- Policy inputs use the same path (automation turns already add `CronCreate`; a run lease or a
  policy-supplied `toolDisallowlist` is merged by CommandInbox), so they appear in the same report.

## Executed

- `pnpm exec tsx --test packages/shared/test/turn-tool-withholding.row2519.test.ts` -> 2 pass (model).
- `pnpm exec tsx --test apps/orvlet-cli/packages/core/test/turn-withheld-tools.row2519.test.ts` -> 3 pass.
- `TSX_TSCONFIG_PATH=./tsconfig.json pnpm exec tsx --test packages/ui/test/turnToolWithholding.row2519.test.tsx` -> 5 pass.
- `pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/last-model-request.test.ts` -> captured record carries `withheldTools`, body omits the tool.
- Real app (row receipt): `/withhold Bash`, send, the scripted model's request offers the other
  tools and not Bash; `/request` shows the withheld section; the next send offers Bash again.

## Not run

- Prefix patterns (`Grep*`) are not supported by the runtime denylist, so the composer accepts exact
  names only. The shared `withholdToolsForTurn` model still supports prefixes for policy callers.
