# Composable answer tools, timers and celebrations

Owner decision 2026-10-20: build the gaps named in
`docs/parity-workstreams/receipts/thesys-openui-review-20261020/README.md` (proposed rows A and B and
idea E) as Orvlet's own implementation. This is a clean-room build. No source file from
thesysdev/openui or thesysdev/open-intelligent-ui was opened, copied or paraphrased, and no
`@openuidev/*` package is a dependency. The work is based on the review's behavioral description and
on Orvlet's existing answer cards (`specs/intelligent-answers.md`).

## What it is

`tool` is a native answer card type. With it, a model can arrange a bounded set of Orvlet-native
primitives into a small working tool, such as a packing list, a day planner, a bill splitter or a
workout timer. The primitives share named local state and use a bounded, deterministic function
library. It goes through the same paths as every other card:

- an `orvlet-ui` JSONL line;
- a closed `json` fence that the strict parser accepts;
- an `AnswerCard` tool call, where `tool` is an offered type.

The parser stays strict. A record that breaks any rule is refused with the first field path, for
example `root.children.2.kind: unknown component "map"`. The fallback and the tool error both name
that path, and the model can correct it. Nothing is reshaped, guessed or retried.

The model cannot supply JavaScript, HTML, CSS, URLs, event handlers or styles. Components render
with Orvlet's own primitives (`Button`, `Input`, `Switch`, `Checkbox`, the chart subset, semantic
`text-ui-*` typography and tokens), so they follow every theme, the keyboard rules and the
reduced-motion setting.

## Record

```json
{"id":"pack","type":"tool","title":"Packing list","state":[{"name":"items","value":[{"text":"Passport","done":false}]},{"name":"draft","value":""}],"root":{"kind":"stack","children":[{"kind":"row","children":[{"kind":"input","label":"Item","bind":"draft"},{"kind":"button","label":"Add","actions":[{"set":"items","to":["append","$items",["record","text","$draft","done",false]]},{"set":"draft","to":""}]}]},{"kind":"list","bind":"items","text":"$item.text","check":"done","removable":true},{"kind":"text","text":["concat",["count","$items","done"]," of ",["len","$items"]," packed"]}]}}
```

- `state`: 0–16 `{name, value}` variables. The name follows the id pattern. The value is a number,
  text (at most 2,000 characters), a boolean, a list of at most 200 items, or a record of at most 12
  fields. A list item is a scalar or a record, and a record holds scalars. The declared value's kind
  (number, text, boolean, list, record) is the variable's type.
- `root`: one component. Containers nest to depth 10. A card has at most 120 components.
- `seed` (optional integer): the base seed for `random` and `shuffle`. The default is 1.

### Components (`kind`)

Every component may carry `when`, an expression. The component is shown only while `when` is true.

| Kind | Fields | Notes |
| --- | --- | --- |
| `stack` | `children` (1–24) | Vertical. |
| `row` | `children` (1–12) | Horizontal, wraps on narrow widths. |
| `grid` | `children` (1–24), `columns` 1–4 | One column at phone width. |
| `card` | `children` (1–24), optional `title` | A nested rounded surface. |
| `text` | `text` (expression), optional `style`: body, heading, muted, strong | Plain text. |
| `metric` | `label`, `value` (expression) | |
| `divider` | — | |
| `input` | `label`, `bind`, optional `inputType` (text, number, date), `placeholder` | Number binds a number variable; text and date bind a text variable; a date is `YYYY-MM-DD`. |
| `select` | `label`, `bind`, `options` (2–12 labels) | Binds a text variable. |
| `toggle` | `label`, `bind` | Binds a boolean. |
| `slider` | `label`, `bind`, `min`, `max`, optional `step` | Binds a number; snaps like a form range. |
| `button` | `label`, `actions` (1–8), optional `variant` (primary, secondary) | |
| `list` | `bind` (a list variable) or `items` (a list expression), `text`, optional `detail`, `check` (a record field), `removable`, `empty` | `$item` and `$index` are in scope for `text` and `detail`. `check` and `removable` need `bind`. |
| `table` | `rows` (a list expression), `columns` (1–8 of `{label, value}`) | `$item` and `$index` are in scope for each column value. |
| `chart` | `rows` (a list expression of records), `mark` (bar, line, area, point), `x`, `y` (field names), optional `xType` (nominal, ordinal, quantitative, temporal) | Drawn by the existing validated chart subset. |
| `timer` | `mode` (countdown, stopwatch, interval), `label`; `seconds` (countdown, 1–86,400); `work`, `rest` and `rounds` (interval); optional `onDone` (actions) | See "Timers". |
| `celebrate` | `when`, `message` | See "Celebration". |

An unknown `kind` is refused with the list of known kinds. So are unknown fields, a `bind` that
names no variable or a variable of the wrong type, and `$item` outside a list or table.

### Expressions

An expression is a number, a boolean, `null`, a string or an array `[function, ...arguments]` with at
most 8 arguments. A string that starts with `$` and a letter is a reference: `$name`,
`$name.field`, `$item`, `$item.field` or `$index`. Any other string is literal text. Use
`["text", "$5"]` for literal text that starts with `$`. One expression has at most 64 nodes and
depth 10. Unknown functions, wrong arity and undeclared names are refused at parse time.

Functions:

- Numbers: `add sub mul div mod pow min max abs neg round floor ceil sqrt clamp` (`round` takes
  optional digits), `payment(principal, annualRatePercent, months)` (standard amortized payment,
  0% = principal/months).
- Comparison and logic: `eq ne lt le gt ge and or not if`.
- Text: `text concat upper lower trim contains format(number, decimals) currency(number, code)
  plural(count, one, many) split(text, separator) join(list, separator, field?)`.
- Lists: `list len append remove(list, index) at first last toggle(list, index, field)
  setField(list, index, field, value) where(list, field, value) pluck sum(list, field?) average
  count(list, field?) sort(list, field?, "desc"?) unique range(n) shuffle(list, salt) group(list,
  field)`, where `group` gives `{key, count}` records in first-appearance order.
- Records: `record(key, value, ...)` and `get(record, field)`.
- Dates (`YYYY-MM-DD`, proleptic Gregorian, no time zone): `addDays addMonths daysBetween weekday
  formatDate`.
- Random: `random(salt)` and `shuffle(list, salt)` are seeded by the card's `seed` plus the salt
  through the existing 32-bit mix, so the same card always gives the same values. There is no
  `now`, `today` or clock function. A planner asks for its start date through a date input.

Limits: each evaluation spends at most 20,000 steps, with list functions charged per item.
`range` gives at most 200 numbers. Every produced list keeps at most 200 items, every text at most
2,000 characters and every record at most 12 fields. A function that would exceed a limit, divide by
zero, read a missing field or get a mistyped argument gives *unavailable*. A text slot shows "—" for
unavailable, a `when` is treated as false, and a `set` action that evaluates to unavailable changes
nothing and reports the failure on the card. Evaluation is pure: no I/O, no timers and no
`eval`/`Function`.

### Actions

A button runs its actions in order, all at once, against one copy of the state:

- `{"set": name, "to": expression}`: the value must match the variable's type;
- `{"reset": name}` or `{"reset": "all"}`: back to the declared default;
- `{"copy": expression}`: copies the text through the platform's explicit copy, only on the click;
- `{"followUp": expression}`: places an editable draft in the owning conversation's message box
  through the existing follow-up target (`specs/intelligent-answers.md`, "Follow-up drafts"). It is
  never sent. The draft follows the same rules: it starts with a letter or digit, has no links and is
  at most 2,000 characters.

If any `set` would produce the wrong type, unavailable, or a state over 32 KiB, the whole click
changes nothing and the card says "That action could not run with these values." There is no fetch,
model call, tool call or navigation.

### Lists

A bound list shows each row's `text` and `detail`. With `check`, a row has a checkbox bound to that
boolean field. With `removable`, a row has a Remove button. Both write to the variable. Keyboard: Tab
reaches every control, Space toggles a checkbox and Enter or Space activates Remove. Empty lists show
`empty` (default "Nothing here yet.").

## Timers (row B)

`timer` is a native control with Start, Pause and Reset buttons.

- `countdown` counts down from `seconds`.
- `stopwatch` counts up, to at most 24 hours.
- `interval` alternates `work` and `rest` seconds for `rounds` rounds (1–50, each phase 1–3,600
  seconds) and shows "Round 2 of 8 · Rest".

The time is drawn as `m:ss` (or `h:mm:ss`) in tabular figures inside a `role="timer"` element. A
separate polite live region announces only changes in state (started, paused, reset, next phase,
done). Ticks are never announced. When a countdown or interval finishes, the card shows "Done" with
emphasis and runs `onDone`, which uses the same action rules (for example `set finished true` to
trigger a celebration). It runs once per finish.

Timer state (running, the moment it started counting and the elapsed time) lives in the answer
interaction owner. It survives streaming, completion, collapse and row virtualization. A running
timer keeps counting while it is off screen, because elapsed time comes from timestamps, not from
ticks. The display refreshes four times a second only while a timer is running and mounted. It sends
no notification, plays no sound and requests no permission. Like other card state, it resets when the
app restarts.

## Celebration (row B)

`celebrate` shows `message` in a polite status region when `when` becomes true. With normal motion,
a short burst of confetti pieces (decorative, `aria-hidden`, at most 24, colored from theme tokens,
seeded positions) plays once for each change from false to true. It lasts about 1.2 seconds. When
the operating system or Settings → Appearance asks for reduced motion (`usePrefersReducedMotion`),
nothing moves: the message shows with a static badge only.

## Model guidance and the AnswerCard tool

- **Full** desktop guidance gains a short description of `tool` with one parsed example.
- **AnswerCard** offers `tool` in Full and in Compact from a 64K window, alongside the row 1464
  kinds. It does not appear in the Compact 32K–64K core schema. Its JSON Schema definitions are
  written in `packages/shared/src/answer-cards/tool-schema.ts`: a flattened `toolComponent` (one
  component object with a `kind` enum and every kind's fields; the tool description names each
  kind's fields), `toolExpression` and `toolAction`, in the subset that local constrained
  decoders compile (no `pattern`, `format`, `propertyNames` or number bounds). They are part of
  the hand-sized flattened Full AnswerCard schema (`specs/intelligent-answers.md`, "Constrained
  card generation"; `specs/provider-neutral-models.md`, "Prompt size"); the parser in
  `tool-model.ts`, run by the handler, stays the only authority on per-kind fields. A test
  validates every example against both that schema and the parser.
- The tool description carries four short recipes for the shapes people ask for most: a shopping
  list, a day planner whose dates follow a date input, a bill split that adds each person's share of
  the tip once, and an interval timer. It also states that every state reference starts with `$`
  (a bare word is literal text), that a list's `text` must name a field every item has, and that an
  invented plugin function is not available. Compact's prose has no room for the `tool` lines, and
  local models otherwise wrote `append` against the literal text `items`, hardcoded planner dates,
  multiplied a bill share by its fraction twice, or built a countdown instead of an interval timer.
  The recipes are model-facing guidance only: the same parser and qualification scorer decide what
  is shown and what passes, so no acceptance check is relaxed. A test parses each recipe and scores
  it with the production evaluator.
- The tool handler runs the shared parser (`packages/shared/src/answer-cards/tool-model.ts`). Its
  refusal names up to four paths.

## Qualification (idea E)

- A separate corpus, `ORVLET_INTERACTIVE_ANSWERS_CORPUS=tools`, version 1, has four authoring
  prompts:
  - a shopping list with add, remove and check;
  - a trip day planner with date arithmetic;
  - an itemized bill split;
  - a workout interval timer.
- `interactiveAnswerToolsQualification.ts` scores each case by driving the card's own state and
  actions through the production evaluator. Examples: adding an item grows the list, a date plus 3
  days equals the expected date, the shares sum to the bill, and the timer has the requested work,
  rest and rounds.
- Known-good cards pass, and broken variants fail with stated reasons.
- `tests/fixtures/answer-card-receipt-screenshots.mjs` adds a screenshot pass to any
  qualification receipt. It replays each case's scored assistant rows in an isolated Electron
  profile through the scripted loopback model, then saves light and dark screenshots at phone width
  (390 px) and desktop width (1,280 px) next to the receipt. The receipt JSON gains a `screenshots`
  list. It is evidence for a person to review; screenshots are not scored.

## Ownership and boundaries

The state for tools and timers is a new `tool` entry of `AnswerInteractionState`, held by the
existing 256-entry owner. Its key is the workspace identity (`workspaceIdentity?.trim() ||
workspacePath`), the session, the assistant row and the component definition. Stored values are
checked again against the declared types on every read, and anything invalid falls back to its
default. No Main process, service, network, provider, CommandInbox or persistence change is made.

## Acceptance

- **Parser.** Every component and function, plus every refusal with its path: unknown kinds and
  functions, unknown fields, wrong bind types, `$item` out of scope, depth and count limits,
  expression limits, hostile keys.
- **Evaluator.** List, text, date and number functions, seeded `random` and `shuffle`, step-budget
  exhaustion, size limits and unavailable propagation.
- **Actions.** All-or-nothing `set`, reset, copy only through the platform, and a follow-up draft
  through the target only.
- **Renderer.** Shopping list add, check and remove; planner date arithmetic; bill split; timer start,
  pause, reset and finish with `onDone`; celebration with and without reduced motion; state through
  remount; no fetch.
- **Tool.** The AnswerCard schema validates the examples, and the handler refuses invalid cards with
  their paths.
- **Real model.** A real local-model run composes a tool and a timer.
- **Real model (row 1949).** At least one locally runnable model, in the Compact profile with a 64K
  window, passes 3 of the 4 tools corpus cases through the real desktop protocol, and its receipt
  records each case's content check and score.
- **Electron.** An isolated profile with a scripted model; light and dark screenshots at phone and
  desktop width.
