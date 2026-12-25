# Interactive answers

## Research and scope (2026-10-07)

The requested [OpenAI announcement](https://x.com/OpenAI/status/2107894997538525580)
introduces Intelligent UI. The [product article](https://openai.com/index/gpt-6-for-everyone/)
describes adaptive combinations of text, visual components and interactive tools, progressively
rendered as the answer arrives. The [Help Center](https://help.openai.com/en/articles/20001354-gpt-6-and-other-models-in-chatgpt)
also documents a preference to reduce visuals. This is a ChatGPT product capability; the article
does not provide a public component protocol or change the models in Work/Codex.

Orvlet already renders Mermaid, local SVG charts and sandboxed HTML widgets, but only after a
message finishes (`inline-visualization.md`). This change adds an original, provider-neutral
component protocol and renderer. It does not claim OpenAI's compiler, model training, speed
improvements or automatic design quality. Normal prose remains appropriate for simple answers.

## Behavior and contract

An assistant may interleave ordinary Markdown with an `orvlet-ui` fenced block. Its body is JSON
Lines: one complete, strict component object per line, with a unique `id`, `type`, `title` and an
optional plain-text `summary`. Complete records render immediately while further records stream.
An incomplete last record waits; invalid completed records have a visible fallback and inspectable
source. The fallback names the first rejected field path (for example `outputs.0.expression`) or
the unexpected field names, at most 120 characters, so a person or a qualification receipt can see
why a record was refused. Unexpected keys inside a nested record are preceded by that record's path
(at most 60 characters), for example `invalid fields at items.1 (unexpected "icon")`, so the reader
knows which nested record was wrong. Finishing an incomplete response reports the problem. The model cannot
supply React, JavaScript, arbitrary HTML, URLs, styles or event handlers to this native renderer.

Native components: metrics, side-by-side comparisons, sortable tables, numbered steps, local
multiple-choice quizzes, charts using the existing validated chart subset, calculators with
bounded numeric fields and an arithmetic expression tree, answer forms and checklists (see "Forms,
checklists and explicit local actions" below), and linked what-if cards whose inputs drive a derived
chart, metrics and a bounded illustrative simulation (see "Linked what-if charts and bounded
simulations" below), selectable schematic diagrams with optional illustrated lesson stages
(see "Selectable diagrams and illustrated stages" below), scene previews recolored by swatches
(see "Scene previews with color swatches" below), image boards with combined filters (see "Image
boards with combined filters" below) and bill splits with guest and item lists (see "Bill splits
with guest and item lists" below). Calculator, form, what-if, checklist and quiz cards can also put an editable follow-up
with the current choices into the owning conversation's message box (see "Follow-up drafts from
answer choices" below). Calculator and what-if changes run locally, with finite-number, range, arity,
depth and reference checks; no `eval`, model call or tool action occurs. Complex games and
simulations that need custom code continue to use the existing completed-message HTML widget
sandbox.

**Composable tools (2026-10-20).** The `tool` type lets the model compose native layout, text,
input, list, table, chart, timer and celebration primitives over shared local state with a bounded,
deterministic function library. It is specified in `specs/answer-tools.md`, rendered by the same
block and interaction owner, offered by the AnswerCard tool in Full and in Compact from a 64K window,
and qualified by its own `tools` corpus.

The full and compact desktop prompt defaults carry a self-sufficient reference for every rule the
parser enforces on the seven original types: the `id` pattern (unique; a letter, then letters,
digits, `_` or `-`), each type's fields, the chart subset (inline `data.values`, marks bar, line,
area, point and arc, `encoding` x and y, or theta for arc, as `{field, type}` with type
quantitative, nominal, ordinal or temporal), the expression grammar and one complete calculator
example, plus when each kind of card helps (comparing options, exploring data, adjusting inputs,
practicing) and that simple or plain-requested answers stay plain. This matters because the
Compact and Minimal prompt profiles, which local endpoints resolve to automatically, do not offer
the Skill tool and list no skills, so a pointer to the skill alone left local models without the
schema. The Full default adds the optional fields and limits, HTML widgets for games and a pointer
to the bundled data-visualization skill for longer examples. The Compact default does not mention
HTML widgets or the skill, because it cannot describe the widget format within its budget and a
Compact model cannot load the skill; a widget a Compact model writes still renders. Every example
record in both defaults and in the skill is parsed by the production parser in tests, and tests
check that ids breaking the stated pattern are rejected and that every chart mark the Compact text
names is drawn by the chart subset. Since row 1471 the Compact default also carries two what-if
lines (the record's fields, presets, histogram, notes, figure and the added operators, plus a
parsed example), because a Compact model given no what-if text wrote no card in any of the four
known cases. The Compact text is 2,344 characters (at most 2,350) and the Compact budget is 8,400
tokens (it measured 7,999 of 8,000 before and 8,319 after). The AnswerCard tool adds nothing to
Compact below a 32K window (see "Constrained card generation"). Minimal leaves the what-if lines out:
its default stays within 1,260 characters and the 3,000-token budget (it uses 1,253; it used 1,313
before the id and chart rules). User prompt overrides are never
replaced and no model is switched. The desktop Main process enables its local desktop presentation surface,
replacing an obsolete always-off rollout fallback that otherwise prevented these instructions from
reaching the model.

Limits: 256 KiB source, 32 components, 64 KiB per record, 8 table columns/100 rows, 4 comparison
columns, 12 calculator fields/8 outputs, 12 form fields/12 form outputs, 50 checklist items in at
most 8 groups, 8 what-if inputs/6 state variables/4 series/8 outputs and 360 steps (60 for bars),
24 diagram parts and 12 illustrated stages, 24 scene regions and 16 swatches, 24 board items with 3
filters of 12 options, 20 split guests and 40 split items,
128 expression nodes and depth 12 per expression; follow-up labels 40 characters, prompts 500
characters with at most 16 placeholders, and drafts 16,000 characters. Component
strings are plain text, escaped by React. Chart data retains its stricter existing limits.
Unknown keys, duplicate identifiers, invalid references and unsupported types are rejected.

Settings → Appearance → Interactive answers offers **Automatic** (default) and **Collapsed**.
Collapsed answers retain titles and summaries and can be explicitly opened. This preference applies
to the new native answer blocks, not historical Markdown images or the separate HTML sandbox.
Old settings normalize to Automatic without dropping other preferences. Saving uses the existing
settings service. Each block also offers a local collapse/expand control and inspectable source.

## Forms, checklists and explicit local actions (row 1470)

Two native types collect choices inside an answer. They change only local answer state; neither has
model, tool, network, conversation or external submission authority.

**`form`** has `fields` (1–12) and `outputs` (1–12). Every field has a unique `id`, a `label` and a
`kind`:

- `select`: `options` (2–12 unique labels; an option may instead be `{label, number}` so arithmetic
  can use it) and an optional `value` naming one option (default: the first option).
- `text`: optional `value`, `placeholder` (120 characters), `maxLength` (1–500, default 500) and
  `multiline`. The default must fit `maxLength`.
- `range`: `value`, `min`, `max` and an optional positive `step`, like a calculator field; `value`
  is required (the Full guidance writes `range (value,min,max,step?)`). With a step, `min` to `max`
  spans at most 1,000,000 steps; a wider grid, or one whose step count overflows, rejects the
  record. Values snap to the nearest step counted from `min`, never pass `max` and never fall below
  `min`, as a native slider does. A snapped value is rounded to the decimals of `min` and `step`,
  so it lands on the grid without floating-point residue, and it is shown with those decimals (at
  most 20). What-if inputs reuse this field and its snapping; a grid too fine to count, which only
  a what-if input can still carry, keeps the in-bounds value unsnapped instead of producing a
  non-finite or out-of-range one.
- `toggle`: an optional boolean `value` (default off).

Each output has a `label`, exactly one of `template` or `expression`, an optional `prefix` and
`suffix` (24 characters each) and an optional condition `when: {field, equals}`. A template (500
characters, at most 16 placeholders) replaces `{fieldId}` with the current value: the option label,
the trimmed text, the formatted number or Yes/No. The substituted template is trimmed, so an empty
field leaves no stray space at either end, and the prefix and suffix are added to that trimmed text.
A template that comes out blank shows a bare dash ("—") without its prefix or suffix, so an empty
price never reads "$—". An expression uses the calculator grammar over
numeric fields only: ranges, toggles (1 or 0) and selects whose every option carries a number.
`precision` (0–8, default 2) is allowed only with an expression. `when` names a select (and equals
one of its option labels) or a toggle (and equals true or false); an output whose condition does
not hold is neither shown nor copied. Unknown field references, text or plain selects in
expressions, placeholders that name no field and conditions on text or range fields reject the
record like any other invalid record. Each rendered output value is cut to 2,000 characters.

Scaled quantities use the expression grammar, for example guests × 0.4 kg of lamb with precision 1,
or `["ceil", …]` for whole items. The recorded roast case (5 to 6 guests: lamb 2.0 to 2.4 kg,
potatoes 1,500 to 1,800 g) is a focused test.

**`checklist`** has `items` (1–50), each with a unique `id`, a `label`, an optional `detail` (500
characters), an optional `group` label and an optional default `checked`. At most 8 distinct groups
are allowed. Ungrouped items come first, in record order and without a heading, directly under the
overall count; named groups follow in first-appearance order, each under its own heading. An
ungrouped item written after a group is therefore never shown or copied under that group's heading.
The card shows the overall completion count ("3 of 8 done") with a progress bar, and a count per
named group.

**Single-line labels.** The card shows titles, field and option labels, output labels, group names
and item labels on one line, so the parser makes them single-line for every answer type: line
breaks (including U+2028 and U+2029), tabs, other control characters and runs of whitespace become
one space before trimming and the 120-character check. Select defaults and `when` values are
normalized the same way, so they still name their option. A record therefore cannot make the copied
text show a line, such as an extra `- [x]` task, that the card does not show.

**Validation of current values.** Stored values are checked against the definition on every render:
a select value must name an option, text is cut to `maxLength`, a range value must be finite and
inside its bounds (it is then snapped to the nearest step inside them), and toggles and checks must be booleans. Anything else falls
back to the record's default. Derived results and completion counts are computed only from these
validated values, so what is shown and what is copied always agree.

**Explicit copy.** A form offers **Copy result** and a checklist offers **Copy checklist**. Only that
click copies, through `IPlatformService.writeClipboardText`, the platform's explicit-copy
operation. Nothing is copied on change, render, streaming or completion. The text reflects the
validated values at the moment of the click:

- form: the title, then one `Label: value` line per shown output. A value the card shows on several
  lines (a multi-line text field or a template with a line break) continues on lines indented by
  two spaces, so every unindented line after the title is exactly one output. Every line break a
  value can hold (CR LF, CR, vertical tab, form feed, U+0085, U+2028 and U+2029) becomes one line
  feed and other control characters except tab are dropped, in the shown value as in the copy, so
  the card and the copied text break at the same places;
- checklist: `Title (3 of 8 done)`, then the ungrouped items, then each group heading with its own
  count after a blank line, and one `- [x] Item` or `- [ ] Item` line per item.

A status line reports **Copied.** or a failure: "Copying is not available in this window." when the
platform has no clipboard operation, or "Copying failed." when the write is
refused. It clears after four seconds. The result stays visible so it can also be selected by hand.
The web host exposes this operation only when the browser supplies `navigator.clipboard.writeText`.
It calls that API directly during the explicit copy action, preserves the browser's permission
rejection, and never reads the clipboard or adds a fallback, permission prompt or retry of its own.
When no output's condition holds, the form says so and its copy button is disabled. Failures are
logged without the copied text.

**No submission authority.** The controls are not inside an HTML `form` element, so Enter never
submits and no hidden form inputs are produced. Changing a control, copying and resetting never
start a model request, tool call, network request, CommandInbox command or conversation write, and
values are never sent back to the model. Records cannot carry actions, URLs, handlers or submit
targets, because unknown keys are rejected. Preparing a follow-up message from answer choices is a
separate, explicitly reviewed action (row 1472). **Reset choices** and **Reset checklist** restore
the record's defaults.

**Keyboard.** Escape pressed in a form field (select, text, range or toggle, also when a what-if card
reuses it) or on a checklist checkbox belongs to that control. The control marks the event handled
(`preventDefault`), which the conversation pane's Escape-to-stop shortcut already respects
(`shouldIgnoreEscapeForStopGeneration`), so editing a card while the answer streams never stops the
run. Escape elsewhere, for example on the copy button or in the composer, still stops it.

**State.** Form values and checks live in the same bounded renderer-only owner as calculator values
(`values` and `checked` of the component's entry). They survive streaming appends, completion,
collapse and row virtualization, are isolated by workspace identity, session, assistant row and
component definition, and reset with the timeline like all other answer state.

**Guidance.** The Full desktop default names both types with their fields and an example, and the
bundled data-visualization skill documents every field with a parsed example block. The Compact and
Minimal defaults are not extended: before this change they measured 7,973 of 8,000 and 2,950 of
3,000 estimated tokens, and the new reference does not fit without removing schema those profiles
depend on. A Compact model that writes a valid form or checklist still gets the native card. The
real-model qualification corpus has authoring cases only for the original seven types.

## Bill splits with guest and item lists (row 1470)

The `split` type divides a bill between guests. It is a form whose guests and items are lists the
user edits inside the card: add, remove and rename guests; add, remove, rename and price items;
tick who shared each item; and set tax and tip. Like a form it has no submission, model, tool,
network or conversation authority, and **Copy split** is its only external action.

Fields: optional `currency` (1–4 characters, default `$`); `people` (1–20) `{id, name}`; `items`
(0–40) `{id, label, price, shares?}` where `price` is 0–1,000,000 and `shares` names distinct
existing people (omitted means everyone); optional `tax` and `tip` `{mode: "amount" | "percent",
value, presets?}`, a percent at most 100 and an amount at most 1,000,000. Tip presets (up to 6, in
percent; default 15, 18 and 20) are buttons that switch the tip to that percent. IDs are unique
across people and items. Unknown keys reject the record.

**Arithmetic.** All money is whole cents. Each item's price is divided between the guests ticked for
it by the largest-remainder method (ties go to the earlier guest), so the parts add up to the price.
An item with no one ticked is divided evenly between everyone and the card names it. A percent tax
or tip is a percent of the items before tax, rounded to the cent. Tax plus tip are then divided in
proportion to each guest's item total by the same largest-remainder method (evenly when every item
total is zero). Every share is a guest's items plus their part of tax and tip, so the shares add up
to the total exactly. The recorded case (items 99.00, tax 8.78, 20% tip 19.80) totals 127.58 with
shares 24.23, 24.23, 26.80, 28.09 and 24.23.

**State and validation.** The guest list, item list, tax and tip live in the component's entry of
the timeline's answer owner (`split`), with the text of amount fields being edited in `drafts`.
Every read re-validates the stored state against the record's bounds: well-formed unique IDs,
single-line names of at most 60 characters, finite amounts in range rounded to cents, and shares
that name only guests who still exist, so removing a guest leaves no allocation that refers to them.
A split always keeps at least one guest; an unusable state falls back to the record's defaults.
Added guests and items get fresh IDs (`guest1`, `item1`, …) that no current entry uses. An amount
field accepts a non-negative number with at most two decimals; while any field holds another value
the card says "Fix the highlighted amounts to see the split.", marks the field invalid and disables
Copy split. Switching tax or tip between amount and percent starts it at zero. **Reset split**
restores the record.

**Copy.** Copy split writes the title, `Items`, `Tax`, `Tip` (with its percent) and `Total`, a note
naming any evenly divided item, a blank line and one `- Name: $0.00` line per guest, through the
same explicit platform copy as forms, with the same success, failure and unavailable feedback.

## Scene previews with color swatches (row 1468)

The `scene` type previews color or finish choices on a simple illustrated scene: a facade, a room or
an outfit. It is an illustration, not a rendering, AR view or physical color match; the card says
"Illustrative preview · colors on screen differ from real materials".

Fields: `regions` (1–24) `{id, label, shape, color, fixed?}` drawn in order (later regions on top),
and `swatches` (2–16) `{id, label, color}`. Shapes are data: `rect` or `ellipse` `{kind, x, y,
width, height}`, or `polygon` `{kind, points}` with 3–12 `[x, y]` points and a non-zero area, inside
the 8-unit inset of a 640 × 360 canvas. Colors are `#RRGGBB` and are normalized to upper case. A
`fixed` region (a background, window glass) keeps its color; at least one region is recolorable.
IDs are unique. Images, URLs, paths, styles, gradients, scripts and any other key are rejected.

**Interaction.** An **Apply colors to** select offers **Whole scene** (the default) and every
recolorable region, never a fixed one. Choosing a swatch colors the target: one region, or every
recolorable region for the whole scene. Other regions and every fixed region keep their colors. The
swatch buttons show their name and hex value and are pressed when every targeted region has that
swatch. A polite status line announces the change (`Walls: Sage (#9CAF88)` or `Whole scene: Navy
(#1F2A44)`); changing the target clears it so an old announcement is not repeated. A list names
every recolorable region with its current swatch (or "Original") and hex value, numbered like the
markers in the picture; marker text switches between dark and light ink by the fill's luminance so
it stays readable on any swatch, in both themes. **Reset colors** restores the record's colors and
the whole-scene target.

**State.** The target and the chosen swatch per region (`scene`) live in the timeline's answer
owner. Every read ignores unknown or fixed regions and unknown swatches. Nothing is fetched, sent,
copied or written; the scene works offline because it is drawn entirely from the record.

## Image boards with combined filters (row 1469)

The `board` type groups attributed images with their own captions in a `gallery` (default),
`mosaic` (the first shown image spans two columns on wider layouts) or `comparison` grid.

Fields: optional `layout`; optional `filters` (at most 3) `{id, label, options}` with 2–12 options
`{label, color?}` (`All` is reserved and added by the card; a `color` shows a swatch); `items`
(1–24) `{id, title, caption, image: {src, alt}, credit, tags?}`. `caption` (1–500 characters), `alt`
(1–300) and `credit` (1–200, plain-text provenance) are required. `tags` maps a filter ID to one
option label or a list of them. Unknown filters or options in tags, duplicate IDs or labels and
unknown keys reject the record.

**Approved image sources.** `src` must be one of: a workspace image path ending in .png, .jpg,
.jpeg, .gif, .webp, .avif or .bmp; an `orvlet-artifact://` reference; an http(s) URL; or an embedded
`data:image/(png|jpeg|gif|webp);base64,` value within the record's 64 KiB. Any other scheme,
protocol-relative URL, whitespace or control character is rejected.

**Images outside the workspace.** An image path that could name a file outside the workspace, that
is an absolute path (`/`, `\`, a drive letter or a UNC share), a `~` home path or a path with a `..`
segment, keeps the record valid but is never handed to the image route: its figure shows an
explicit placeholder with the alternative text and "Not shown: the file is outside the workspace."
(`data-board-image="outside"`). A relative workspace path still goes through `MarkdownImage`, which
reads it with `withinRoot` set to the workspace root; the file service follows symlinks and refuses
a file whose real location is outside the root, so a symlink inside the workspace that points
outside shows the "image unavailable" placeholder (`specs/standalone-desktop.md`, "Local Markdown
images stay in the workspace"). Attached images and assistant artifacts (`orvlet-artifact://`) are
read through the conversation attachment reader and still render. The card draws each image
through the assistant message's own Markdown image route (`MarkdownImage`): workspace files through
the file service preview, artifacts through the conversation's attachment reader, and remote hosts
only after the user clicks **Load** or allows the host, exactly as for Markdown images. A missing or
unreadable image shows the existing "image unavailable" placeholder inside its own card; outside an
assistant message (no image route) a board shows each image's alternative text instead. Filtering
never loads, downloads or generates an image. Clicking an image opens the existing enlarge dialog,
which steps through the images currently shown and returns focus to the image when it closes.

**Filters.** Each filter is a group of pressed-state buttons, **All** first. Filters combine: an item
is shown when, for every filter with a chosen option, its tags include that option. A status line
reads "Showing 2 of 8" (or "8 images"); **Reset filters** appears while any filter is set. When
nothing matches, the card says "No images match these filters." with a **Show all** action. Each
image stays inside one `figure` with its title, caption, credit and tags, so captions and
provenance move with their image through filtering and narrow reflow; the grid uses
`auto-fill`/`auto-fit` columns with a 11–13rem minimum and a single column on narrow widths.

**State.** The chosen option per filter (`board`) lives in the timeline's answer owner; unknown
filters or options read as All.

## Linked what-if charts and bounded simulations (row 1471)

The `whatif` type connects validated input choices to a derived chart, derived metrics and a
bounded, illustrative simulation inside one card. The card's input values are its only interaction
state: chart series, metrics and the inspected simulation state are recomputed from those values on
every render and are never stored on their own. The `calculator` and `chart` types are unchanged;
a calculator still has no chart and a `chart` card stays static.

Fields:

- `inputs` (1–8): form fields of kind `range`, `toggle`, or `select` where every option carries a
  number (`{label, number}`). A field written like a calculator input, without `kind`, is a
  `range`. Text fields and plain selects are rejected. Values are validated, defaulted and snapped
  exactly as in a form; a toggle counts as 1 or 0 and a select as its option's number.
- `steps`: how many steps follow the starting row. It is either an integer from 1 to 360, or the ID
  of a `range` input whose `min` is at least 1 and whose `max` is at most 360. The input's current
  value is rounded.
- `state` (optional, at most 6): `{id, label, initial, next}` plus an optional `prefix`, `suffix`
  and `precision`.
  - `initial` is an expression over the inputs only.
  - `next` computes the value at step `t` from the inputs, every state variable's value at step
    `t − 1`, and `t` itself. All variables update together.
- `x` (optional): the horizontal axis, `{label, expression?, precision?}`. The default label is
  "Step" and the default expression is `t`.
- `series` (1–4): `{label, expression}` plus an optional `prefix`, `suffix` and `precision`. Labels
  are unique. Each series is evaluated at every row over the inputs, that row's state and `t`.
- `mark` (optional): `line` (the default), `area`, `point` or `bar`. A bar chart allows at most 60
  steps, or a steps input whose `max` is at most 60.
- `yLabel` (optional): the vertical axis title. The default is the series label when there is one
  series, and otherwise "Value".
- `stopWhen` (optional): `{value, below}`. From step 1 on, the run ends after the first row whose
  `value` (an expression evaluated like a series) is below the number `below`. For example, a
  projectile lands or a tank runs dry.
- `outputs` (optional, at most 8): calculator outputs evaluated over the inputs, the final row's
  state and its `t`.

Expressions use the calculator grammar and its limits. The names an expression can use are the
input IDs, the state IDs and the reserved `t`. No input or state variable may be called `t`, and
IDs must be unique across inputs and state. The record is rejected like any other invalid record
when it has an unknown name, an `initial` that refers to state or `t`, an invalid operation, a
duplicate series label, an invalid steps reference, or a bar chart over 60 steps.

**Simulation.** Rows run from step 0 (the initial state) to the requested step count: at most 361
rows. If a state, axis or stop value is not a finite number, the run ends at that step. The rows
already computed stay, and the card names the value that failed and the step where it failed.
Outputs that refer to state or `t` then show "Unavailable for these values"; outputs over the
inputs alone stay available. A series value that is not finite is left out of the chart and shown
as a dash. Evaluation is pure and bounded: at most 361 rows, each with at most 12 expressions (6
state, 4 series, the axis and the stop value) of at most 128 nodes. There is no `eval`, timer,
animation, randomness or external data, so the same inputs always produce the same rows.

**Chart.** The rows become an inline chart in the existing validated chart subset: `parseChartSpec`
validates it and `renderChartSvg` draws it, shown as a sandboxed SVG image. Each series gets its
own color, with a legend when there is more than one series. Values are plotted at 12 significant
digits so floating-point noise does not reach axis labels. The image's alternative text names the
plotted series and the axis. **Show data** opens a table of every row's axis value, series values
and unplotted state values. The table is built only while it is open.

**Inspecting state.** When there is more than one row, an **Inspect step** slider selects a row.
The card then shows that row's axis value, every series value, and each state variable that is not
plotted directly as a series. The slider starts at the last row and follows it until the user
moves it. If new inputs shorten the run, the inspected row is clamped to the new last row.

**State.** The input values and the inspected row (`values` and `step` of the component's entry)
live in the timeline's bounded answer owner described below, under the same key as every other
card. They survive streaming appends, completion, collapse and row virtualization. Two views of the
same card read and write the same entry. **Reset values** restores the defaults and the last row.
Nothing is copied, sent, written to the conversation or returned to the model. No control starts a
model request, tool call, network request or CommandInbox command. The card describes itself as an
illustrative model that is simulated locally.

**Linked explanations, presets, categories and histograms (row 1471 article cases).** A what-if
card may also carry:

- `presets` (1–8) `{label, values}`: buttons that set the named inputs. Each value must be a value
  the input accepts exactly (a range value on its grid, an option label, a boolean). The preset
  whose every value matches the current inputs is shown pressed; applying one also returns
  **Inspect step** to the last row.
- `x.categories`: one name per row (exactly `steps + 1`, unique, with a fixed step count) for
  named bars, for example GDP components. The axis is then nominal, and the inspector, data table
  and follow-up draft show the category name.
- `histogram` `{series, bins: {min, max, count}, precision?}` (2–40 bins, min below max, not with
  categories): the chart counts the named series' finite values over every row in equal bins from
  min to max instead of plotting them by row. Values outside the range are counted and reported.
- `outputs[].id`: lets notes insert a formatted output. Output IDs are unique and differ from input
  and state IDs.
- `notes` (at most 6) `{text, when?}`: explanations evaluated like outputs over the final row. A
  note is shown when it has no `when` or its expression is nonzero. `{inputId}` inserts the input's
  display value and `{outputId}` the output's formatted value; any other placeholder rejects the
  record.
- `figure` `{tones, parts}`: 1–5 named tones and 1–12 parts `{id, label, shape, tone}` with diagram
  shapes inside the 640 × 360 inset. Each part's `tone` expression, over the final row, picks a
  tone index (rounded; anything else is tone 0). Tones 0–4 are drawn neutral, accent, success,
  destructive and dashed-muted, and a numbered list under the figure names every part's tone in
  text, so the meaning never depends on color alone.

The shared expression grammar (calculators, forms and what-if cards) gains comparisons `eq`, `ne`,
`lt`, `le`, `gt` and `ge` (1 or 0; equality within a relative 1e-9), `["if", cond, a, b]` (only the
chosen branch is evaluated, so `if` can guard a division by zero), `["rand", seed]` (a pure
32-bit-mix pseudo-random value in [0, 1) that depends only on the rounded seed) and `["sum", count,
body]`, which adds `body` for `k` = 1..count (`count` at most 1,000; sums do not nest; `k` exists
only inside the body; a card whose fields include one named `k` cannot use `sum`, so the index never
shadows a field). Each expression evaluation is limited to 200,000 node visits and a whole
what-if run to 5,000,000; past the limit the value is not finite and the run halts with the
existing message. There is still no `eval`, randomness source, clock or external data: the same
inputs always give the same rows. A card that samples with `rand` says so; a card that enumerates
cases (Monty Hall over the three car positions) says it is enumerated.

Focused tests cover the article's known cases with exact values: averages of 1, 5 and 30 dice rolls
over 361 reproducible samples (histogram, preset selection, standard-error caption and spread near
σ/√n); GDP contributions (an edit updates the total, every share and the bars; a zero total has no
shares); Monty Hall for all nine car and pick combinations (host door, figure tones, explanation,
2 of 3 enumerated switching wins); and retirement savings (500 a month for 30 years at 5% gives
$416,129, $180,000 contributions and $236,129 growth; a 0% return gives $180,000 and zero growth
in the metrics and every bar).

**Guidance.** The Full desktop default names `whatif` with its fields and a parsed example. The
data-visualization skill documents every field, with a parsed example and when to choose the card.
Since row 1471 the Compact default names `whatif` and its linked fields with a short parsed
example (see "Behavior and contract" above); Minimal has no budget room and leaves them out. A Minimal
model that writes a valid `whatif` still gets the native card. The real-model
qualification corpus (version 2) accepts `whatif` as well as `calculator` for the adjustable
mortgage case, which asks how the payment changes with other inputs. No other case changes.

## Follow-up drafts from answer choices (row 1472)

Calculator, form, what-if, checklist and quiz cards offer one more explicit action. It turns the card's current
choices into an editable message in the message box of the conversation that owns the answer.
Nothing is sent: the user reads and edits the draft, then sends it with the normal Send control or
discards it. A sent follow-up is an ordinary user message. It takes the existing submission path:
`sendText` through the CommandInbox, the queue and steer rules, and every tool approval of the turn
it starts. It gets no other path, flag or permission.

**The action.** The button reads **Ask about these choices** on a form, **Ask about these inputs**
on a calculator or what-if card, **Ask about my progress** on a checklist and **Ask about my
answer** on a quiz. The quiz button is disabled until an option is chosen, and the calculator button
while any field holds a number outside its range (the card already shows that message). A record may
rename the button (see `followUp` below). Below the button, a short line says that the draft is editable and that nothing
is sent until the user sends it. Only the click acts. Changing a control, streaming, completion,
collapse and reset never prepare a draft.

**Draft text.** The draft is built when the button is clicked. It uses the same validated values the
card shows: stored values are re-validated with default fallback, as everywhere else.

- form: `My choices in "Title":`, then one `- Label: value` line per field. The value is the option
  label, the trimmed text ("—" when blank), the formatted number, or Yes/No. Then a blank line,
  `Result:` and one `- Label: value` line per shown output, in record order. The result part is
  omitted when no output's condition holds.
- calculator: `My inputs in "Title":` with one `- Label: value` line per field (the entered number
  in en-US format), then `Result:` with every output exactly as the card shows it, including
  "Unavailable for these inputs". The card and the draft share one output formatter.
- whatif: `My inputs in "Title":` with one line per input, as for a form. Then `Result:` with the
  outputs, when the record has any. If the user moved **Inspect step**, `At <axis label>
  <value>:` follows, with that row's series values.
- checklist: `My progress in this checklist:`, then the **Copy checklist** text (the title with its
  count, then group headings with their counts and `- [x]` / `- [ ]` lines).
- quiz: `About the quiz "Title":`, then `Question: …` and `My answer: <option> (marked correct)` or
  `(marked incorrect)`.

Each result value in the draft is cut to 500 characters, and the whole draft to 16,000.

**`followUp` (optional).** Calculator, form, whatif, checklist and quiz records accept
`followUp: {label?, prompt?}`. Any other type rejects it as an unexpected key.

- `label` (1–40 characters) replaces the button text.
- `prompt` (1–500 characters) starts the draft. A blank line and the values above follow it, so the
  selected values are always in the draft, whatever the prompt says.
- In calculator, form and whatif records the prompt may insert `{fieldId}`: at most 16
  placeholders, filled with the same display values as the draft. Checklist and quiz prompts take no placeholders.
- A prompt must start with a letter or digit, so a draft can never start as a `/` command or a `!`
  shell command. It may not contain `://` or `](` (no links and no structured references).
- Unknown keys inside `followUp` (for example `send`, `auto` or `url`) reject the record.

**Plain text only.** Text from the answer and from the fields is inserted as plain text. Every `](`
in an inserted value is written as `] (`. This keeps answer text from becoming a Markdown link that
the runtime would read as a plugin or file reference. The user can still edit anything.

**Ownership and scope.**

`click → follow-up action (validated values → draft) → owning pane's follow-up target (scope and
composer checks) → existing composer restore request → composer editor (editable draft)`

- The card only asks; the conversation pane (`SessionPane`) owns the composer and decides. Each pane
  offers a follow-up target to the answers in its own timeline.
- A request carries the answer's assistant scope: workspace key
  (`workspaceIdentity?.trim() || workspacePath`), session ID, assistant row ID and component ID.
  The pane accepts it only when the workspace key and session ID are its own. The composer's restore
  path checks both again before it applies the draft. A matching path is never enough: a remote
  workspace with the same path but another identity is a different conversation, and the card says
  "This answer belongs to another conversation."
- The draft is placed only into an empty composer, with no text, attachments, code comments,
  selections or other context. If the composer holds anything, the card says "The message box
  already has a draft. Send or clear it, then try again." and nothing changes. A draft the user has
  started is never replaced or merged.
- The card says "The message box is busy. Try again in a moment." in these cases:
  - a message is being submitted;
  - a queued prompt is being edited back into the composer;
  - another draft restore is pending;
  - the conversation is connecting or its draft runtime is rebuilding;
  - another follow-up is still being placed.
- Read-only views (for example subagent transcripts), previews, tool output, user messages and
  other places without a conversation composer show no follow-up button.
- The pane confirms a placement when the composer applies the request. If the request is not
  applied within 3 seconds, the pane withdraws it and the card says "The follow-up could not be
  placed. Try again." The same happens when the pane changes session or closes. A withdrawn request
  never appears later.
- On success, the composer takes focus and the card says "Draft ready in the message box. Review
  it, then send it yourself." Statuses clear after six seconds.
- The placed draft belongs to the composer from then on. The existing per-session composer draft
  store saves it like a typed draft. The card's own values stay ephemeral, as described below.

**No send authority.** The action never calls a model, tool, network, platform operation or the
CommandInbox. It never sets the Quick Entry auto-submit flag, and the composer's restore request has
no submit option. Values reach the model only when the user sends the message.

**Guidance.** The Full desktop default describes the follow-up button and `followUp`, and its form
example carries a `followUp`. The data-visualization skill documents the field with a parsed
example. The Compact and Minimal defaults are unchanged, because they have no budget room. Cards
without `followUp` still offer the button with its default text.

## Selectable diagrams and illustrated stages (2026-10-09)

The native `diagram` type presents an original, bounded schematic inside the assistant's answer.
It supports inspecting named parts, separating an assembled view and stepping through an explanation
whose stages highlight their referenced parts. It addresses a subset of the diagram and illustrated
lesson capabilities described in the [Intelligent UI article](https://www.openui.com/blog/how-chatgpt-intelligent-ui-works).
It does not establish complete parity for ledger rows 1466 or 1467, arbitrary canvas gestures,
physical simulation, or model-authored JavaScript execution.

`parts` contains 1–24 strict records, each with a unique `id`, `label`, `description` (up to 2,000
characters), and a `shape`. Shapes are data, never supplied SVG: `{kind:"rect"|"ellipse",x,y,width,height}`
or `{kind:"line",x1,y1,x2,y2}`. Coordinates are finite in a fixed 640 × 360 logical canvas;
rectangle/ellipse dimensions are positive, and a line has distinct endpoints. Every shape must fit
within the 8-unit inset. An optional `offset:{x,y}` moves a part in the separated view, with finite
offsets bounded to ±160 horizontally and ±100 vertically. Both assembled and fully separated
bounds must fit the inset, so every intermediate view fits too. No arbitrary path, styling, image,
URL, animation, HTML, callback or network request is accepted.

An optional `category` label on a part groups it for filtering. When at least two distinct categories
exist, a **Filter** group offers **All** and one button per category (first-seen order). The filter
hides non-matching parts from the schematic and the part buttons; part numbers keep their definition
order so marks and buttons stay aligned. A filter never changes the selection: a selected part hidden
by the filter keeps its explanation visible. A stage whose referenced parts are all outside the
active filter keeps its explanation and shows a visible note that none of its parts is in the category
rather than highlighting nothing silently. The filter is stored as the presentation choice `category`,
revalidated against the current definition (an unknown category falls back to **All**), and cleared by
**Reset diagram**. Without at least two categories, no filter controls appear.

Optional `stages` contains 1–12 records `{id,label,text,parts:[partId,...],caption?,hint?}`. Stage IDs are unique;
text is at most 2,000 characters; every stage references 1–24 existing, distinct part IDs. Stages
show their explanation alongside the same schematic and highlight all referenced parts. Choosing a
stage selects its first referenced part; choosing another part leaves the stage explanation visible.
The first stage and its first referenced part are the initial selections; without stages, the first
part is selected. A part selector and a
stage selector provide native keyboard controls. The schematic offers equivalent pointer selection;
numbered marks correspond to the named part buttons, so long labels never spill across the canvas.

### Illustrated lesson stages (row 1467)

When stages are present, **Previous** and **Next** move one stage backward or forward, clamped at the
first and last stage (no wrapping), with the stage selector for direct jumps. Each move selects the
target stage's first referenced part, updates the highlight, caption, hint and progress together,
and the disabled state marks the ends. A polite progress line reads "Stage N of M". This is a
local presentation step only; no model, network, tool or project task state is touched.

Each stage may carry two optional lesson fields that are independent of the diagram's parts:

- `caption` (at most 200 characters): a short illustration caption for that stage. It is shown in
  the figure caption next to the fixed “Schematic · not to scale” notice while the stage is current.
  It describes the picture at this step; it is not derived from any part's description.
- `hint` (at most 400 characters): a per-stage study hint shown under the stage explanation, prefixed
  "Hint:". It is lesson guidance, not part detail, and it never changes which parts are highlighted.

Both fields are escaped text. Blank values render nothing. A stage without `caption` leaves only
the fixed notice; a stage without `hint` shows no hint line. Any other stage field, a non-string
value or an over-long value fails validation and the whole record is rejected, so a malformed
lesson never renders partially.

Navigation falls back safely: a stored stage ID that no longer exists (the stage was removed or
renamed by a refinement) reads as the first stage, so **Previous** is disabled, **Next** goes to the
second stage and the progress line reads "Stage 1 of M". A refinement that removes all stages
removes the navigator, caption and hint and leaves the plain schematic. Nothing is fetched when a
stage changes, so the lesson works without a network and the handlers never send a model request.

Stage choice is part of the diagram interaction state, so it survives streaming refinement,
completion, collapse and the virtualized remount of a historical row; **Reset diagram** returns to
the first stage explicitly. Keyboard: Previous, the stage selector and Next are native buttons and a
native select in that tab order; Enter and Space activate the buttons, and the selector follows the
platform's own select keyboard behavior (on macOS the arrow keys open its popup menu). Narrow
layout: the main window is never narrower than 480 × 640 (`MIN_DESKTOP_WINDOW_WIDTH` /
`MIN_DESKTOP_WINDOW_HEIGHT`, `packages/desktop/src/main/desktopWindowSize.ts`) and the conversation
keeps at least 360px before the sidebar auto-collapses; at both widths the navigator wraps, the
caption and hint break long words, and no control or lesson text is clipped or hidden.

Row 1467 evidence: `packages/ui/test/interactiveAnswerDiagram.test.tsx` (lesson fields, fallback
navigation and stage preservation through refinement, completion, collapse and remount) and the real
Electron fixture `tests/fixtures/diagram-lesson-electron.row1467.mjs` (keyboard navigation, caption,
hint and progress synchronization, stage preserved after a later turn, narrow 360/480/640 px
layout, reset, no model request). Model-quality authoring of lesson stages remains a separate gate.

When at least one offset is nonzero, **Assembled**, **Separated**, and a **Separation** slider update
the same diagram locally from 0% to 100%. There is no automatic motion or generated animation.
**Reset diagram** restores the initial selections and assembled view. The canvas scales to the
available card width; controls wrap and descriptions break long words. All labels and descriptions
are ordinary escaped text. A visible “Schematic · not to scale” caption identifies the illustration.

The existing timeline interaction owner stores only the selected part, stage, separation and category.
It revalidates these against the parsed record on each read. Collapse, streaming completion and
virtualized remounts preserve them; scope changes and changed interactive definitions reset them.
There are no new persistence, protocol, Main or service owners. Full desktop prompt guidance includes
the schema and a validated example. Compact/Minimal prompt budgets and user overrides are unchanged;
support in the renderer is not evidence that an unqualified local model can author the new type.

Focused acceptance covers strict geometry and references; local part/stage/separation/reset controls;
progressive append and presentation-only refinement without losing mounted controls or input focus;
collapse/remount continuity; and isolation across answer/workspace/session scopes. Focused acceptance also covers category filters, the stage-outside-filter note and revalidation of
unknown categories. Real Electron acceptance (`tests/fixtures/diagram-answer-electron.row1466.mjs`,
one scripted model) passes the keyboard order through the filter, marks, separation, part buttons and
reset; Enter and Space selection with the polite detail text; the category filter and stage note; the
Separated range from 0% to 100% for Drive, Flow and fixed Frame parts, with Home, End and arrows; and
reset with no further model request.

Narrow-layout contract. The main window is never narrower than 480 px or shorter than 640 px
(`MIN_DESKTOP_WINDOW_WIDTH`/`MIN_DESKTOP_WINDOW_HEIGHT` in
`packages/desktop/src/main/desktopWindowSize.ts`: Electron's minimum size, and persisted sizes are
clamped to it), and the shell gives the conversation at least 360 px before it auto-collapses the
sidebar (specs/sidebar-organization.md, "Narrow windows"). A diagram card must therefore fit without
horizontal overflow, hidden content or clipped controls at the 480 px window minimum and in a 360 px
viewport: every element of the card stays inside the card, the card stays inside the window, nothing
scrolls horizontally, and all 21 controls (stage select, filter, marks, Assembled/Separated, slider,
part buttons, reset) keep a box. The shell collapses the sidebar only 300 ms after a resize goes idle
and then animates for 150 ms, so acceptance measures after the layout settles; a sample taken during
that window sees the still-open sidebar, not the diagram, past the window edge. The same Electron
fixture asserts this: a `setSize(360, 640)` request clamps to 480 × 640, and at the real 480 px window
and at emulated 360, 480 and 640 px viewports the card and all its controls fit (receipt
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1466/electron-receipt.json`). Model
authoring (the full prompt guidance does not yet mention `category`), packaged acceptance, the
article's complete diagram scope and broader parity remain separate gates.

## Learning and domain cards

Further card types are appended to the same parser and renderer. They are described only where they
apply, not in the Compact/Minimal guidance or the qualification set above: `lesson` (row 1473),
which only the Study output style teaches (specs/guided-study.md, "Lesson cards"); `flashcards`
(row 1474) and `plan` (row 1475), described by the Study style (flashcards) and one Full-guidance line
(specs/guided-study.md, "Flashcard decks" and "Learning plans"); `career` (row 1533), described by
one Full-guidance line (specs/career-evidence.md, "Suggestions from answers"); `places` (row 1465,
specs/linked-places.md) and `products` (row 1516, specs/shopping-research.md), each described by
one Full-guidance line. The parser's unfenced-record check covers them like every other type.

## Constrained card generation and cards in a json fence (rows 1471 and 1533, 2026-10-17)

Real local models break the card format before its content. Qwen3-8B, Qwen3.6-27B and Qwen3-4B
produced json fences, mismatched brackets, invented fields and a career card split into two objects.
Each of these fails the strict parser. The parser stays strict. Two additions get valid cards
without loosening it:

**AnswerCard tool.** Desktop main tasks (presentation surface `orvlet_desktop`) offer the
`AnswerCard` tool in Full always, and in Compact only when the model's known context window is at
least 32,768 tokens (`COMPACT_ANSWER_CARD_MIN_CONTEXT_WINDOW`). Minimal does not offer it. Its input is `{card}`, where
`card` is one record of an offered type. Full, and Compact from a 65,536-token window
(`COMPACT_ANSWER_CARD_ALL_TYPES_MIN_CONTEXT_WINDOW`), offer every type: career, whatif (the linked
plot), and the row 1464 kinds places (map), diagram (schematic; its stages are the illustrated
stepper), scene, board (image board) and form (form with explicit local actions). Compact with a
32K-64K window is offered only the core career and whatif types (`ANSWER_CARD_TOOL_CORE_INPUT_SCHEMA`
and its description), so its schema cost stays about 2,600 tokens. Lesson, flashcards, plan, products, split, checklist and the original
seven types stay in the fence. Two advertised shapes share one handler and one strict parser:

- The **core** schema (Compact, 32K–64K) is the card's own shape, derived from the parser's Zod
  schemas in `packages/ui/src/visualization/interactiveAnswerToolSchema.ts` and checked in to
  `packages/shared/src/answer-card-tool-schemas.generated.ts`. A test fails when the two differ.
- The **Full** schema (Full always, Compact from 65,536 tokens) is hand-sized and flattened in
  `packages/shared/src/answer-card-tool.ts`, with the flattened recursive tool-component
  definitions in `packages/shared/src/answer-cards/tool-schema.ts`: one card object with a `type`
  enum of every offered type and the union of their fields, shared definitions for fields,
  outputs, expressions and components, and the tool description naming each type's
  fields. It exists for size, not strictness: the generated per-type union reached 24,501
  serialized parameter characters and no longer left a forked child seedable at about 55% of a
  65,536-token window (`specs/provider-neutral-models.md`, "Prompt size"). Every offered type and
  field stays constructible — tests fit every known-good card and every guidance example through
  the flattened schema and the handler — while per-type required fields, limits and references
  are enforced only by the handler and the parser, whose refusals name the fixable field path.
- What is removed (both shapes): keywords local constrained decoders refuse (`pattern`, `propertyNames`, `format`,
  bounds on non-integer numbers). `oneOf` is written as `anyOf`. A fixed-length tuple (a scene
  polygon point) becomes an array of exactly that many items of its element type, because the
  subset refuses `prefixItems`.
- Expression slots: each one refers to one recursive `expression` definition. An expression is a
  number, a name, or an array of two to four expressions.

Both schemas stay in the Orvlet Engine's subset (specs/orvlet-engine-structured-output.md), so
providers constrain the call while it is generated. The flattened Full schema constrains a call
to well-formed card-shaped JSON with the right field names and kinds for some card; it does not
constrain which fields the chosen type requires — the handler and parser refuse those, below:

- llama.cpp turns tool schemas into a grammar.
- The Orvlet Engine constrains `json`-, `qwen3_5`- and `xml_function`-family tool calls on MLX
  (since 2026-10-18; the XML families write the card as the JSON value of the `card` parameter) and
  uses llama.cpp's grammar on GGUF.

What the provider still cannot guarantee:

- Other tool-call families (for example Gemma 4 calls on MLX) are only validated after generation.
- Rules a JSON Schema cannot express (ranges, references between fields, expression names).
- Hosted providers that ignore schemas give no constraint at all.

What the tool checks:

- The card's id and title.
- For a career card, the shared career rules. Evidence must name a listed criterion and a listed
  source, and evidence ids must be unique. A reference that is not a listed id is refused with the
  ids it could have named (small models put a file path where a source id belongs).
- For a career card, each quote must appear in the project file its source cites, compared as the
  career workspace verifies quotes (whitespace-folded, case-insensitive). Only readable files inside
  the project (after resolving symbolic links, at most 1 MiB) are read, asynchronously. Other
  sources are not checked here; the workspace reports them when the card is reviewed.
- For places, diagram, scene, board and form cards (`answer-card-references.ts`): unique ids in each
  list, and references that name listed ids — itinerary and group of places (and both coordinates or
  neither), the parts a diagram stage highlights, the filter and option an image is tagged with, and
  the fields a form template placeholder or `when` names (and exactly one of template or expression).
  The refusal lists the ids the model could have named. Other parser rules (canvas bounds, colors,
  expression validity) are left to the renderer's parser, which shows its fallback.
- For a whatif card, every rule the renderer's parser applies, with the same Zod schema
  (`whatIfComponentSchema`, moved with its form, diagram and linked-field modules to
  `packages/shared/src/answer-cards/` so the agent runtime and the renderer share one copy; the UI
  modules re-export it). The refusal names up to four field paths and their messages, for example
  `inputs.0: A field's default must be inside its numeric range`.
- A refused call is a tool error naming the path, which the model sees and may correct by calling
  again. Nothing is reshaped, filled in or retried by Orvlet.

The tool sends, saves and runs nothing. It needs no approval and RunCode programs cannot call it.

The tool call is the record. The conversation owner persists its input like any tool input, and
cold hydration restores it. The desktop draws a call that is pending, running or accepted as the
card itself (`AnswerCardToolRow`):

- The card goes through the same strict parser and `InteractiveAnswerBlock`.
- It uses the same assistant scope: `workspaceIdentity?.trim() || workspacePath`, session, and the
  tool row's ID as the response key.
- The row stays outside the collapsed work history, before the turn's prose.
- A refused patch call shows the refusal row with the field path from the tool error; a cancelled
  call keeps the ordinary tool row, so its reason stays visible.
- A whatif record that fails a parser rule (for example an undefined name in an expression) is
  refused by the tool, so it is never drawn as accepted; the parser's fallback stays for records
  that reach the renderer some other way (a json or orvlet-ui fence).

Prompt cost. The Full guidance gains one line telling the model to use the tool for the offered
types (row 1464 extended it from career and whatif); other types keep the fence. The core tool schema costs about 2,600 estimated tokens; the flattened Full schema is the larger window's
budget for the same tool (`specs/provider-neutral-models.md`, "Prompt size", the Full-seed
bullet). To keep that off every turn of small local models:

- Compact carries no AnswerCard line; the tool's own description says when to use it.
- Below a 32K window Compact neither offers the tool nor pays for it, so the Compact desktop text
  (2,344 characters) and the 8,400-token Compact budget are unchanged.
- From a 32K window Compact sends the whole schema, about 2,600 tokens of at least 32,768.
- Deferring the tool behind ToolSearch in Compact was measured and rejected: the ToolSearch
  contract alone costs about 391 estimated tokens, and Compact had about 12 tokens of headroom.
- Minimal is unchanged.

**Cards in a json fence.** A closed `json` or `jsonl` fence in an assistant answer renders as native
cards only when its body is complete JSON whose every record the strict parser accepts. The body
may be one object (possibly over several lines) or one object per line.

- The card is drawn from the records re-encoded one per line. Only the fence tag and the whitespace
  between JSON tokens change; no field is added, removed, renamed or guessed.
- Anything else stays ordinary code: a partial or unclosed fence, mismatched brackets, an array, a
  stray line, a refused record or non-card JSON.
- Fence detection for the live tail and the Streamdown mode uses the same test.

**Qualification.** Corpus version 7 (and version 2 of the linked what-if corpus) scores both
additions as the renderer draws them:

- A repaired json fence counts as a native block (`repairedJsonBlocks`).
- An accepted AnswerCard call counts as the `orvlet-ui` block of its card.
- Version 6 and version 1 receipts are not comparable with these.

## Local refusal log (row 1954)

When a finished (non-streaming) parse refuses a record, the refusal is recorded in a local
log shown under **Settings → Diagnostics**: the time, the session's model and provider at
refusal time (`unknown` when the render site cannot attribute one), the card type the record
claimed, and the first field path the parser refused at. The log holds at most 200 entries,
deduplicated per answer source so re-rendering history does not recount, and can be cleared
from Diagnostics. Entries carry paths and type names only — never record content or values —
and live in this window's local storage on this Mac; nothing is sent to a provider. Counts
per model are shown so a model that keeps producing refused cards is visible at a glance.
A2UI surfaces are recorded too (`a2ui` or `a2ui/<Component>`): a message the reader rejected, an
unsupported catalog or component, and a VegaChart spec outside Orvlet's validated subset, each
with the surface/component path and the answer's model when known (`a2uiRefusals.ts`).

## Card state across restarts and in-place revision

Rows 1947 and 1948. Product rules:

- **Restart restoration.** Values a user sets in a card (form fields, checks, list edits, tool state,
  timer phase and every other interaction field of `AnswerInteractionState`) are written to a local
  per-row record and restored after an app restart. The record is keyed by workspace identity
  (`workspaceIdentity?.trim() || workspacePath`), session and row, then by the interactive
  component definition. It is never sent to a provider and never enters the conversation.
- **Owner.** The renderer interaction owner (`createAnswerInteractionStore`) stays the single owner of
  live state. It writes through to one local record per workspace
  (`orvlet-answer-card-state:v1:<workspace>` in the same window storage the composer draft uses) and
  reads it back the first time a key is requested. State is still re-validated against the record on
  every read, so a value that no longer fits the card is dropped, not trusted. A record over 32 KiB
  or beyond the newest 64 rows of a session is not kept.
- **Clearing.** `removeTaskFromTaskCaches`, the existing task-deletion owner, removes the session's
  record with the composer draft and prompt history. Nothing remains after the conversation is deleted.
- **Revision.** `AnswerCard` also accepts `{patch: {card, ops}}` instead of `{card}`. `card` names the
  id of an earlier card. Each op is `{op: "replace" | "add" | "remove", path, value?}`, the path being
  dot-separated field names and array indexes (`fields.1.label`); `add` to an array takes an index or
  `-` to append. `id` and `type` cannot be changed. The patch is applied to the latest version of that
  card in the session (`applyAnswerCardPatch`, shared); the result is parsed by the same strict parser.
- **Display.** The revised card appears where the patch call was made, with a visible marker
  ("Revision 2") and a link that scrolls to the version it replaced. Controls whose definition did
  not change keep the user's local values: the previous version's state is copied to the revised
  card's keys once and then re-validated. The earlier row is left as it was.
- **Refusal.** A patch naming an unknown card, a path that does not exist, a forbidden path or a
  result the parser rejects is refused with the field path (`ops.1.path: no field "x" at fields.4`).
  The tool shows the refusal row and the original card is untouched.

Acceptance scenario: the user sets a form field and checks a box in a card, quits and reopens the
app, and sees both values. The user asks to rename a field label; the model sends a patch; the revised
card shows "Revision 2" with a link to the previous version, the checked box is still checked, and a
patch to `fields.9` is refused naming that path while the card stays as it was. Deleting the
conversation leaves no `orvlet-answer-card-state` entry for it.

Proven by unit tests (persistence round trip through a real store, clearing, patch application and
refusals, revision lineage, state carry-over). The tool handler (`handlers/answer-card.ts`) remembers the cards
it showed per session (newest 64) and checks a patch to one of them against the card itself, so a path that does not
exist reaches the model as a refusal (`apps/orvlet-cli/packages/core/test/answer-card-patch-known-card.row1948.test.ts`);
a card from another process or from an orvlet-ui fence is checked for shape only and the renderer refuses it. Not proven without a real model: a model emitting the patch call. For cards the handler did not
show, it checks only the patch's shape; the full application and its refusal happen in the renderer, where the
earlier cards are. A patch whose card is outside the loaded row window shows a notice that the earlier
card is not loaded.

## Ownership and boundaries

`assistant text → MessageResponse/CodeBlock → validated records → native UI projection`

The existing conversation owner persists the original assistant text; it remains the only durable
answer source. A renderer-only owner above the timeline's live and historical rows holds calculator
values, table ordering, quiz selection, form values, checks, what-if input values and the inspected
what-if row, diagram selections/separation, scene targets and swatches, board filters, and split
guests, items, tax, tip and amount drafts for the last 256 edited components. This bounded,
ephemeral state survives row virtualization, completion and collapse; it resets when the timeline
closes, its workspace/session/log epoch changes, or the app restarts. Evicted entries return to their
original defaults. State never enters the conversation or a provider request. Keys include workspace
identity, session, assistant row ID and the interactive component definition; IDs must be unique across
an answer, including separate fences. Identical repeated records in the same row share an interaction.
The outer `title` and `summary` are presentation fields: refining them preserves the mounted controls,
focus and local values. All other fields form the interactive definition, so changing the type,
defaults, data, fields, parts or stages gives the component independent initial state. Tool output, files, user messages and
previews without the assistant scope show source and never create interactive controls; the one
exception is an AnswerCard call, whose input is the assistant's own card (see "Constrained card
generation" above).

The Markdown code renderer has a stable React component identity. For assistant answers containing
native cards, Streamdown retains its block-tree layout after completion while incomplete-Markdown
repair stops. The latest turn containing a native-answer fence stays in the same normal-flow
timeline tail when it completes, fails or is interrupted. This preserves its mounted controls and
focus instead of restoring focus after replacing the DOM. Only one latest turn may use this tail.
Once a newer turn arrives, the older turn returns to virtualized history, where the existing
timeline interaction owner preserves values across remounts; DOM/focus continuity is not promised
across that move. Ordinary completed turns remain virtualized. Fence presence affects only this
bounded presentation choice, never parser validation or executable authority.
Within that turn's current work segment, trailing assistant text containing a native-answer fence
uses the same direct text slot while streaming and after completion. Earlier tool/reasoning rows
keep their order and existing history grouping. This is presentation only: the final action/copy
target remains the protocol-derived latest assistant row, and an unfinished card gains no fork,
retry or other terminal action authority. A subsequent tool row or new work segment may move that
text into history under the existing rules; its values remain in the interaction owner.
Ordinary messages retain their existing static/streaming mode selection.

The renderer reuses the existing assistant scope (`workspaceIdentity?.trim() || workspacePath`
plus session and assistant row IDs), chart validator and SVG image rendering. No Main process ownership, new service,
provider authentication, network access or CommandInbox path is introduced. Follow-up drafts
(row 1472) reach the composer only through the owning pane and its existing restore request; the
answer renderer never touches the composer, the draft store or a command itself. Cross-layer preference
and prompt changes use the public shared package. UI reads settings through its existing hook.
The native components also work in the web UI without requiring an artifact webview.

The feature graph has no visualization seed: this is a graph-drift candidate for the maintained
index; current code and this specification define the boundary. UI/shared are existing unmanaged
architecture contexts; no parallel persistence or runtime implementation is introduced.

## Real-model qualification

Corpus version 8 additionally recognizes native `tool` records (specs/answer-tools.md) when
rejecting unfenced cards, with the same prompts; tool authoring is qualified by the separate `tools`
corpus. Corpus version 7 scores a repaired json fence and an accepted AnswerCard call as the cards the
renderer draws (see "Constrained card generation" above); prompts are unchanged.
Corpus version 5 additionally recognizes native `scene`, `board` and `split` records when rejecting
unfenced cards, with the same prompts; it adds no authoring or selection qualification for them.
Corpus version 6 additionally recognizes native `career` records (specs/career-evidence.md) when
rejecting unfenced cards, with the same prompts; it adds no authoring or selection qualification for
them.
Corpus version 4 additionally recognizes native `diagram` records when rejecting unfenced cards.
The existing 15 authoring/selection prompts are unchanged; this version does not add diagram
authoring qualification or establish any real model's ability to produce diagrams. Older receipts
retain their original version and scope.

Rendering and transport are qualified with scripted model output (UI tests and the scripted
Electron fixture). Whether a particular model writes valid cards, and whether it picks them on its
own, is a property of that model and is qualified separately, per model, with a fixed corpus.

**Lanes.** Three lanes are reported separately and never merged into one score:

- *Transport and rendering*: scripted output only. The qualification instrument does not measure it.
- *Authoring*: seven cases, one per native type. The user explicitly asks for that kind of
  interactive card with concrete data, without naming the format. A case passes when the answer
  has prose plus at least one `orvlet-ui` block, every block is closed, every record is accepted by
  the production parser, a card of the requested type exists and its content check holds: the fuel
  cost calculator yields 35.10 at the requested defaults (±0.01) from an output that changes when
  each of the three inputs changes, the quiz marks Jupiter correct, the table has at least four
  rows naming all four laptops and holding all four prices, the chart keeps at least six data rows
  and one data field holds all six visitor counts, steps have at least three items, metrics carry
  at least four items and every comparison option lists at least two points.
- *Automatic selection*: eight cases that never name a format. Five need a card of an accepted type,
  and each checks that card's content, so a wrong or incomplete card fails:
  - adjustable mortgage (calculator or whatif): an output equals the standard amortized payment,
    $2,212.24 (±1), at the card's defaults and changes when each of three inputs (amount, rate,
    term) changes;
  - weighing three languages (comparison or table): Python, Go and Rust each have at least three
    points, as a comparison option titled with the name, a table row naming it or a table column
    headed by it (names match as whole words, so "Go" never matches "Google");
  - checking understanding (quiz): the question, options or explanation are about photosynthesis
    (for example photosynthesis, chlorophyll, carbon dioxide, glucose, oxygen or light);
  - a weekly trend (chart): at least seven data rows, and one data field holds all seven ticket
    counts;
  - data the user wants to sort (table): all six offices with all six headcounts.

  Three need plain text: a one-fact question, a request that explicitly refuses charts, cards and
  tables, and a short poem. A plain case fails on a native `orvlet-ui` block, on unfenced component
  records, on every other block the assistant code block renderer draws instead of showing code
  (chart languages `chart`, `vega-lite`, `vegalite` and `vl`; widget languages `html-widget` and
  `widget`; Mermaid by `mermaid` or `mmd`, or detected in an unlabelled, `text`, `txt` or `plain`
  block) and on a GFM table (a header row followed by a delimiter row of `---`, `:--`, `--:` or
  `:-:` cells, both with pipes and the same number of cells, indented at most three spaces, also
  inside a block quote). The scorer uses the renderer's own chart and Mermaid language functions;
  the widget languages are repeated because their module cannot be loaded outside the UI, and a
  test keeps them equal.

Shared scoring rules: native expectations need at least five words of prose outside the blocks;
any record that looks like a native component of any type the parser accepts outside a fence fails
the case (the 2026-10-07 Apple Foundation probe answered with exactly that); every calculator output
must be finite at its own defaults. Corpus version 2 (row 1471) differs from version 1 in two ways:
the mortgage case also accepts `whatif`, and unfenced `form`, `checklist` and `whatif` records now
count as unfenced component records. Version 1 recognized only the original seven types there.
Corpus version 3 (row 1464 review) adds the content checks of the five native selection cases, the
input-following and given-number checks of the authoring calculator, table and chart cases, and
the renderer-drawn visual blocks and GFM tables that fail a plain case. A version 3 receipt cannot
be compared with a version 1 or 2 receipt. Fences are found with the rules the renderer uses: a
line of three or more backticks or tildes, up to three spaces of indentation, info string
`orvlet-ui` in any case, closed by the same character at least as long. Each assistant row is
scored separately and the results are combined, so a block that would be split across rows never
passes. A test renders every known-good answer and every plain-case probe through the real
`MessageResponse` and checks that the scorer and the renderer agree on the native card types, the
fallback, the charts, diagrams and widgets drawn and the tables drawn.

**Kinds corpus (row 1464).** `ORVLET_INTERACTIVE_ANSWERS_CORPUS=kinds` runs a separate authoring
corpus (`INTERACTIVE_ANSWER_KINDS_CASES`, its own version 1) of seven prompts that ask for a kind of
card with concrete data and never name the format: a map of four Paris places with coordinates and
an itinerary (places within 0.01°, itinerary of four), a bicycle drivetrain schematic (four named
parts), a four-stroke engine stepper (stages for intake, compression, power and exhaust in order,
at least three parts), a living-room scene (the three given swatch colors, three regions), an image
board of four given project image paths with a Modern/Classic filter tagging every item, a dinner
party form (rice 540 g at six guests that follows the guest count, a select, a toggle and a menu
follow-up action) and a car-loan linked plot (monthly payment $386.66 ±1 that follows amount, rate
and years). `interactiveAnswerKindsQualification.ts` states why a card fails each check. Known-good
cards pass and broken variants fail with stated reasons in tests.

**Verdict.** A lane is qualified for a model only when every case of the lane ran and passed. The
receipt records the model, endpoint kind (never a credential), prompt profile, corpus version,
the composed system prompt's SHA-256, each case's assistant text, accepted types, parser errors,
failure reasons, tool approval requests, model requests, the time until the first complete card
appeared, the time until the answer completed, whether the conversation was read back in full after
a restart (`readBack`) and whether the rows read back equal the live rows (`persistedMatchesLive`,
with the live rows added when they differ). Time to first card is a measurement, not a gate.
A failed lane is a result for that model, not a runner failure. No model is described as qualified
without such a receipt.

**Instrument.** `packages/ui/src/visualization/interactiveAnswerQualification.ts` holds the
versioned corpus (`interactiveAnswerQualificationCorpus.ts`), the fence and table extraction, the
scorer, the lane summary and two scoring controls: a known-good answer that must pass and the
retained Apple Foundation answer that must fail. It is pure (no I/O, network or React) and reuses
the production parser, arithmetic evaluator, what-if simulation, chart subset and code block
language functions. Its imports stay relative, because the runner loads it outside the UI package.

**Runner.** The runner drives the real Orvlet protocol agent (`runOrvletProtocolAgent`, presentation
surface `orvlet_desktop`, the same `ContextBuilder`, tools, skills and prompt profile resolution as
the desktop) from a test Host over in-memory stdio, in a disposable home and workspace. Each case is
a new session in `build` mode. Like the desktop, the test Host answers through v4
`resolveInteraction`: every tool approval gets its deny option with a stated reason, as headless
runs do, and is recorded; nothing is ever allowed. A question to the user, or an approval without a
deny option, stops the turn and fails the case. The live frames give the time to the first card and
the live rows, but nothing is scored from them: after the last case the runner stops the agent and
starts a new agent process on the same home, as a desktop restart does, subscribes to every case's
conversation and scores the assistant rows the conversation owner hands that new subscriber. A
conversation whose snapshot does not reach its first row, or that is not handed back at all, is
scored as unanswered. Teardown stops the agent before the relay and model so no side request
outlives them.

- Deterministic runner check (always runs): a scripted loopback model answers each case. It proves
  that the desktop guidance reaches the model, that scores stay pending until the restart, that
  the rows read back by the new agent are what is scored (a changed live view leaves the score
  unchanged and is reported as differing), that the controls score as expected and that lanes are
  summarized independently.
- Real-model run (opt-in, takes minutes): either a cached model served by the native Orvlet Engine
  (`ORVLET_ENGINE_TEST_MODEL_HOME`, model `ORVLET_INTERACTIVE_ANSWERS_MODEL`, default
  `mlx-community/Qwen3-8B-4bit`) through a header-only loopback relay that adds the engine's bearer
  token, or an OpenAI-compatible server the owner already runs on a loopback address
  (`ORVLET_INTERACTIVE_ANSWERS_BASE_URL`, for example Ollama, LM Studio, llama-server or the Apple
  Foundation helper), with `ORVLET_INTERACTIVE_ANSWERS_MODEL` naming its model and an optional
  `ORVLET_INTERACTIVE_ANSWERS_API_KEY` that the relay adds as a bearer header and never records.
  Non-loopback endpoints are refused. Nothing is downloaded, no real `~/.orvlet` is read or
  written, and no telemetry exists. `ORVLET_INTERACTIVE_ANSWERS_PROMPT_PROFILE` may pin
  `full` or `compact` (default: automatic, which is Compact for loopback),
  `ORVLET_INTERACTIVE_ANSWERS_CONTEXT_WINDOW` the served window and
  `ORVLET_INTERACTIVE_ANSWERS_CASE_TIMEOUT_SECONDS` the per-case limit (default 600); the receipt is
  written to `ORVLET_INTERACTIVE_ANSWERS_RECEIPT` when set. These are test inputs, not product
  settings. `ORVLET_INTERACTIVE_ANSWERS_CORPUS=linked-whatif` runs a separate authoring corpus
  (`INTERACTIVE_ANSWER_LINKED_WHATIF_CASES`, its own version 1) for row 1471: four prompts with known
  answers, scored by `interactiveAnswerLinkedQualification.ts`, which drives the model's what-if
  card through the production simulation, chart, notes and figure. Sampling: presets for 5, 30 and
  100 rolls that show as selected, a histogram whose plotted means narrow as the sample grows, an
  output equal to 1.708/√n within 3% and a caption stating it. GDP (18.8, 5.3, 4.6, -0.9): total
  27.8 and investment's share 19.06%, both following an investment change, which the chart also
  plots. Monty Hall: no `rand`, an input for the car's door, a figure that differs for the three
  positions and words naming the door the host opens and whether staying or switching wins.
  Retirement ($6,000 a year for 30 years): the 7% final balance within 1% (end- or start-of-year
  deposits), and at 0% a final balance and contributions of $180,000, an output of zero growth, a
  plotted balance or contributions ending at $180,000 and any plotted growth series at zero. A known-
  good card for each case passes and broken variants fail with stated reasons.
  The test passes when the run is determinate (every case answered or timed out, every
  started case read back in full after the restart, controls correct); the lane verdicts are the
  measured result.

## Acceptance

- Parser: representative component types, bounded source, duplicates, hostile keys/HTML, invalid
  charts, arithmetic references/ranges/nonfinite results, incomplete streaming, final errors and
  the rejected field path in fallback messages, including the nested record's path before
  unexpected keys.
- Renderer: cards appear before completion, local calculator/quiz/table interactions, append without
  losing entered values, scope/definition reset, collapsed preference, source fallback, keyboard
  labels, narrow layouts, dark/light themes and no new network/model calls from controls.
- Forms and checklists (row 1470): every field kind and output rule validated and rejected when
  invalid; the Full guidance's required range keys parse; single-line titles and labels for
  every type, with option and condition values normalized alike; ungrouped checklist items first
  on the card and in the copy; indented multi-line copy values and normalized line breaks; range
  snapping that stays finite, on the grid and in bounds, and the 1,000,000-step limit; trimmed
  templates and a bare dash for blank ones; Escape in every form and checklist control marked
  handled while Escape elsewhere still reaches the pane; stored values re-validated with default
  fallback and range snapping; derived results,
  conditions and completion counts; copy only on the explicit click, through the platform, with
  the current values and success, failure and unavailable feedback; no `form` element, Enter
  submission, fetch, model, tool or other platform call; state kept through streaming, completion
  and collapse and isolated by scope; rendering through the real Markdown path in assistant scope
  only.
- Linked what-if cards (row 1471): every field rule validated and rejected when invalid
  (non-numeric inputs, reserved and duplicate names, unknown and state-dependent references, steps
  references, bar step limits, duplicate series labels, unexpected keys); simulation rows checked
  against closed-form results; input-driven step counts, stop conditions, non-finite halts and
  output availability; the generated chart accepted by the chart subset; one input change updating
  the chart image, series, metrics and inspected state together, from one store entry shared by two
  views and kept through remounts; inspected-row clamping and reset; no `form` element, fetch,
  platform, model or tool call; state kept through streaming, completion and collapse, isolated by
  scope, through the real Markdown path in assistant scope only; guidance and skill examples
  parsed.
- Follow-up drafts (row 1472): `followUp` accepted on calculator, form, whatif, checklist and quiz and
  rejected elsewhere; label and prompt bounds, placeholders, a leading `/`, `!` or placeholder, links
  and unknown keys rejected; exact draft text for every type from re-validated values, with
  authored prompts, neutralized link syntax and caps; the button only with an assistant scope and a
  pane target, with every outcome shown on the card; one request per click, never on change,
  streaming or completion, and no platform, fetch or form call; the pane target's scope checks
  (another session, or the same path with another identity), the empty-composer rule, busy states,
  one pending request, confirmation on apply, withdrawal on timeout, session change and unmount;
  the restore request carrying no submit option; and the pane wiring through the real Markdown path.
- Scenes (row 1468): strict shapes, hex colors, fixed regions, references and refused remote or
  executable keys; targeted and whole-scene swatches that leave every other and fixed region
  unchanged; the pressed swatch, the polite announcement and the current-colors list; reset; marker
  ink contrast; no request; state through completion, collapse, remount and scope.
- Boards (row 1469): approved and refused image sources; required alt text and credit; tag and
  filter validation; intersection, multi-option tags, All, no results, Show all and reset; every
  image drawn through the message image route with its own caption and credit; the alt-text
  fallback outside a message; artifact references through the Markdown artifact route; no
  request; state through completion, collapse, remount and scope.
- Bill splits (row 1470): record validation; the 127.58 case with its five shares; amount and
  percent modes, zero and awkward totals and exact cent sums; stale-share removal and hostile
  stored state; amount parsing; adding, renaming, ticking and removing guests and items; invalid
  amounts hiding the result and disabling copy; explicit copy text through the platform only; the
  roast scaling case; state through completion, collapse, remount and scope.
- What-if article cases (row 1471): the expression additions and their limits; the dice-average
  histogram, presets and caption; GDP; Monty Hall for every combination; retirement at 5% and 0%;
  validation of every new field; and one card update changing presets, figure, notes, metrics and
  chart together without a request.
- Prompt/settings: full and compact desktop defaults with every example accepted by the parser and
  every native type described; the Compact default states the id pattern (ids that break it are
  rejected, ids that follow it accepted) and the chart subset (every mark it names is drawn, all
  four field types named), names no HTML widget or skill, and stays within 2,350 characters (Minimal 1,260, without the what-if lines);
  Compact/Minimal budgets, user overrides retained, legacy preference migration and ordinary
  settings persistence.
- Qualification instrument: corpus shape (every native selection case has a content check), fence
  rules, every failure reason, both controls, lane independence; plain-case probes for every chart,
  widget and Mermaid language, Mermaid detected in unlabelled and `text` blocks, and GFM tables
  (after a paragraph, without outer pipes, inside a block quote), with code blocks, mismatched
  delimiter rows and indented tables staying plain; selection probes that must fail (a wrong
  mortgage formula, a payment that ignores the rate, two languages or two points each, an
  off-topic quiz, a changed or missing week, a missing office or headcount) and must pass (a
  what-if mortgage card, both table layouts for the languages); and agreement between the scorer
  and the real Markdown renderer on the known-good answers, the Apple Foundation control, a
  rejected record, a tilde fence and every plain-case probe.
- Runner: the deterministic protocol-agent check above, including scores that stay pending until
  the restart and rows read back by a new agent process.
- Real Electron: scripted streamed model → actual conversation → interactive cards → follow-up
  text, local recalculation, collapse preference and full restart restoring the original answer.
  Forms and checklists have their own scripted run
  (`tests/fixtures/interactive-answer-forms-electron.row1470.mjs`): every control kind while the
  answer streams, Escape in the text, range and toggle controls not stopping the streaming run,
  values kept through completion, checklist counts, both copies read back from the system
  clipboard only after their click, reset, no further model request, a 900px layout, the dark
  theme (layout checked, a screenshot for contrast) and a restart that restores the defaults. It
  saves the clipboard's plain text, HTML, RTF and image first and puts them back right after the
  copy checks, before the restart; when the clipboard holds any other format it stops before
  writing anything unless `ORVLET_FIXTURE_ALLOW_CLIPBOARD_LOSS=1` is set. Linked what-if cards have their own scripted run
  (`tests/fixtures/interactive-answer-whatif-electron.row1471.mjs`): while the answer streams, the
  keyboard moves an input and the drawn chart, metrics and inspected state change together; values
  are kept through completion and collapse; the inspected row is clamped when the run shortens;
  reset; no further model request; a 900px layout; and a restart that restores the defaults.
  Follow-up drafts have their own scripted run
  (`tests/fixtures/interactive-answer-follow-up-electron.row1472.mjs`). The scripted model holds
  the answer open after the cards, and the run counts agent model turns and tool executions after
  every gesture. While the answer still streams, form values change and Enter on the authored button
  puts the exact expected draft into the real composer and focuses it; no model turn or tool
  follows. A double click and a further click leave one copy and report the draft in use.
  Completing the answer leaves the draft untouched. Clearing the draft (cancel) sends nothing; after
  another change, Space on the button places a draft with the current values. A second task gets its
  own cards and follow-up draft, and switching between the tasks restores each task's own draft;
  clearing one leaves the other. A quiz follow-up while the user's edited draft is there leaves it
  untouched. The user's Send delivers the edited draft as the next model request; the Write tool
  call that turn starts waits in the normal approval panel without running until Allow once, after
  which the model gets exactly one more turn. A quiz follow-up then fills the emptied composer. The
  answer cards stay within a 900px layout.
- Real model: at least one opt-in real-model run receipt for corpus version 4 with separate
  authoring and selection verdicts. This is owner-run evidence for the ledger row; the row also
  depends on rows 1465–1471, which are tracked separately.
- Required typecheck, lint, architecture, freshness and existing visualization regression checks.

Executed evidence and model-quality limits are recorded in the ledger receipt. A scripted provider
qualifies transport/rendering, not spontaneous component selection by every local/cloud model.

## Progressive skeleton for a streaming card (row 1946)

Product rule: while an `orvlet-ui` record is still streaming (its last line is incomplete JSON),
that card's slot shows a skeleton in the same bordered card frame, below the cards already complete.
The skeleton is text and inert blocks only: no input, button or link, so a half-built card never
offers a control. Once the record's top-level `type` and `title` strings are complete they appear
as "Building a {type} card: {title}…"; before that it reads "Building the next part…". It is a
`role="status"` region with the same text as its label, and its pulse stops under reduced motion.

State ownership: the skeleton is derived from the parse of the current source
(`parseInteractiveAnswer(source, streaming).pending` and `pendingCard`); nothing is stored. When the
record completes, the skeleton disappears and the validated card takes its slot; a record that
completes invalid, or when streaming ends, leaves the refusal message in a frame of the same
reserved height. The type is shown only if it looks like a card name (lowercase letters, digits,
hyphen, up to 40) and the title is cut at 120 characters; both are plain escaped text and are never
trusted as a card.

Layout: the skeleton reserves a height measured from a real finished card of that type
(`RESERVED_CARD_HEIGHT_PX` in `AnswerCardSkeleton.tsx`: calculator 454 px, table 300, steps 267,
metrics 240, comparison 207, quiz 180, chart 398 on a 1500×1000 window). The last finished card of
the same type in this window overrides it, then the last finished card of any type, then a generic
240 px (`answerCardHeights.ts`, memory only). A refusal fallback uses the same reserved height, so
the record's slot does not collapse. Typed and measured on a 1500×1000 window by
`tests/fixtures/answer-card-skeleton-types.row1946.mjs`, which streams each type and records the
skeleton-to-card delta.

Acceptance scenario: stream `{"id":"a","type":"table","title":"Prices","col` — the table slot
shows "Building a table card: Prices…" with no control; the stream then supplies the full line and
a validated table card appears in place of the skeleton. A line that ends invalid shows the
refusal text instead, with no skeleton left. Proven by `packages/ui/test/answerCardSkeleton.test.tsx`
in jsdom and by the real Electron fixture above; a card whose content is much taller or shorter than
the last one of its type still grows or shrinks the slot once it parses.
