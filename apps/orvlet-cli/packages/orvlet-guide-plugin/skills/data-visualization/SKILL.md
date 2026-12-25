---
name: data-visualization
description: "Compose useful interactive answers with native orvlet-ui cards (comparisons, calculators, tables, quizzes, steps, metrics, charts, forms, checklists, linked what-if charts and simulations, scene previews, image boards, bill splits), Mermaid diagrams, Vega-Lite charts or sandboxed HTML widgets. Choose a visual format when it helps; simple questions still get plain text."
when_to_use: "A comparison, explanation, plan or calculation benefits from visuals or changing inputs, even when the user did not explicitly ask for a chart."
---

# Charts and diagrams in the transcript

## Native interactive answers

Use `orvlet-ui` for a fast, theme-aware answer with native controls. Write **one compact JSON object
per line**, not an array and not pretty-printed multiline JSON. Complete records appear while the
rest of the answer streams. Interleave blocks with ordinary explanations and source citations.
All fields below are strict: do not invent properties, URLs, styles, markup or event handlers.
Each record needs a unique alphanumeric `id` (letters first, `_`/`-` allowed, at most 64 characters),
`type`, `title` (120 characters) and a useful optional `summary` (1000 characters).

```orvlet-ui
{"id":"comparison","type":"comparison","title":"Choose a route","summary":"Illustrative tradeoffs; verify current travel times.","options":[{"title":"Train","items":["Time to read","Fixed departures"]},{"title":"Car","items":["Flexible stops","Parking needed"]}]}
{"id":"split","type":"calculator","title":"Split the bill","summary":"Assumes an equal split and tip on the entered total.","inputs":[{"id":"bill","label":"Bill total","value":100,"min":0,"max":100000},{"id":"tip","label":"Tip percent","value":20,"min":0,"max":100},{"id":"people","label":"People","value":4,"min":1,"max":100,"step":1}],"outputs":[{"label":"Per person","expression":["div",["mul","bill",["add",1,["div","tip",100]]],"people"],"prefix":"$","precision":2}]}
```

- `comparison`: `options` (2–4), each with `title` and `items` (1–12 plain strings).
- `metrics`: `items` (1–8), each `{label, value, detail?}`; `value` is a string, not a number.
- `steps`: `items` (1–20), each `{title, text}`. Use explicit times in the text for schedules.
- `table`: `columns` (1–8 labels), `rows` (at most 100 arrays of matching width), cells are strings,
  finite numbers, booleans or null. Clicking a heading sorts locally.
- `quiz`: `question`, `options` (2–8 labels), `answer` (zero-based index), `explanation`. Clicking an
  option shows feedback. This is local practice, not a graded submission or hidden answer storage.
- `chart`: `spec` is a chart object in the Vega-Lite subset below, with inline data only.
- `calculator`: `inputs` (1–12) `{id,label,value,min,max,step?}` and `outputs` (1–8)
  `{label,expression,prefix?,suffix?,precision?}`. Fields need finite bounds and a default within
  them. An expression is a number, an input ID, or `[operation, operand, operand]`; binary operations
  are `add sub mul div pow min max`. Unary operations are `[operation, operand]` with
  `abs sqrt sin cos log exp round floor ceil` (trigonometric inputs in radians). No JavaScript.
  Expression limits: depth 12, 128 nodes. Precision 0–8, default 2. Undefined/overflow results show
  unavailable. For discrete quantities use `round`/`floor`/`ceil` explicitly in the expression;
  the optional step is an input increment, not an integer restriction.
- `form`: `fields` (1–12) and `outputs` (1–12). Each field is `{id,label,kind,value?}`:
  - `select`: `options` (2–12 unique labels, or `{label,number}` objects when arithmetic needs a
    number per option); `value` names an option and defaults to the first.
  - `text`: `value?`, `placeholder?` (120 characters), `maxLength?` (1–500), `multiline?`.
  - `range`: `value`, `min`, `max`, `step?`; values snap to the step like a slider.
  - `toggle`: `value?` (true or false, default false).

  Each output is `{label, template | expression, prefix?, suffix?, precision?, when?}` with exactly
  one of `template` and `expression`. A template (500 characters, at most 16 placeholders) inserts
  `{fieldId}`: the option label, the text, the number or Yes/No. An expression uses the calculator
  grammar over range fields, toggles (1 or 0) and selects whose options all carry a number;
  `precision` only applies to expressions. `when: {"field": id, "equals": value}` shows an output
  only for one option of a select or one state of a toggle. **Copy result** copies the title and
  one `Label: value` line per shown output, and only when the user clicks it.
- `checklist`: `items` (1–50), each `{id,label,detail?,group?,checked?}`, in at most 8 groups. The
  card shows "3 of 8 done" overall and per group. **Copy checklist** copies the list as Markdown
  task lines when the user clicks it.
- Follow-up drafts: `calculator`, `form`, `whatif`, `checklist` and `quiz` cards also show a button
  (for example **Ask about these choices**). It puts an editable message with the user's current
  choices into the message box. Nothing is sent until the user sends it. The optional
  `followUp: {label?, prompt?}` renames the button (at most 40 characters). It also starts the draft
  with a request you suggest (at most 500 characters, starting with a letter or digit, no links). A
  calculator, form or whatif prompt may insert `{fieldId}`; checklist and quiz prompts take no
  placeholders. The current choices always follow the prompt. Use it when the user's choices lead
  to a natural next request.

```orvlet-ui
{"id":"trip","type":"form","title":"Weekend packing","summary":"Adjust the trip; the list follows your choices.","fields":[{"id":"nights","kind":"range","label":"Nights","value":2,"min":1,"max":7,"step":1},{"id":"weather","kind":"select","label":"Weather","options":["Mild","Cold","Hot"]},{"id":"carry","kind":"toggle","label":"Carry-on only","value":true},{"id":"note","kind":"text","label":"Note","placeholder":"Anything special"}],"outputs":[{"label":"Shirts","expression":["add","nights",1],"precision":0},{"label":"Outerwear","template":"Warm coat and gloves","when":{"field":"weather","equals":"Cold"}},{"label":"Liquids","template":"Travel-size bottles only","when":{"field":"carry","equals":true}},{"label":"Summary","template":"{nights} nights, {weather} weather. {note}"}],"followUp":{"label":"Ask for a packing list","prompt":"Write a packing list for {nights} nights in {weather} weather. Carry-on only: {carry}."}}
{"id":"leave","type":"checklist","title":"Before leaving","summary":"Tick items off as you go.","items":[{"id":"tickets","label":"Print or download tickets","group":"Documents"},{"id":"id","label":"Passport or ID","group":"Documents"},{"id":"plants","label":"Water the plants","group":"Home"},{"id":"lights","label":"Switch off the lights","group":"Home"}]}
```

- `whatif`: inputs linked to a chart, metrics and an optional step-by-step simulation, all
  recalculated in the view whenever an input moves.
  - `inputs` (1–8): `range` fields (a calculator-style input without `kind` is a range), `toggle`
    fields (1 or 0) or `select` fields whose options are all `{label,number}`. No text fields.
  - `steps`: how many steps follow the starting row, 1–360, or the `id` of a range input whose
    `min` is at least 1 and `max` at most 360 (its value is rounded).
  - `state` (optional, at most 6): `{id,label,initial,next,prefix?,suffix?,precision?}`. `initial`
    uses the inputs only. `next` is the value at step `t`, computed from the inputs, every
    variable's value at step `t − 1` and `t`; all variables update together.
  - `series` (1–4, unique labels): `{label,expression,prefix?,suffix?,precision?}`, evaluated at
    every row over the inputs, that row's state and `t`.
  - `x` (optional): `{label, expression?, precision?}`, default label "Step" and expression `t`.
    `yLabel` (optional) titles the vertical axis.
  - `mark` (optional): `line` (default), `area`, `point` or `bar` (bar: at most 60 steps).
  - `stopWhen` (optional): `{value, below}` ends the run after the first step whose `value` is
    below `below`, for example when a thrown ball lands.
  - `outputs` (optional, at most 8): calculator outputs evaluated at the last row.

  Expressions use the calculator grammar. Names are the input IDs, the state IDs and the reserved
  `t`; IDs are unique across inputs and state, and none may be `t`. A value that is not a finite
  number stops the run at that step and the card says so. The user can inspect any step and open
  the data table. State the model's assumptions in the summary: it is an illustration, not a
  forecast.

```orvlet-ui
{"id":"loan","type":"whatif","title":"Loan payoff","summary":"Monthly interest on the remaining balance and a fixed payment; no fees. Illustrative.","inputs":[{"id":"amount","label":"Loan amount","value":20000,"min":1000,"max":100000,"step":1000},{"id":"rate","label":"Interest rate (%)","value":6,"min":0,"max":20,"step":0.25},{"id":"payment","label":"Monthly payment","value":400,"min":50,"max":5000,"step":25}],"steps":360,"state":[{"id":"balance","label":"Balance","initial":"amount","next":["max",0,["sub",["mul","balance",["add",1,["div","rate",1200]]],"payment"]],"prefix":"$","precision":0},{"id":"interest","label":"Interest paid","initial":0,"next":["add","interest",["mul","balance",["div","rate",1200]]],"prefix":"$","precision":0}],"x":{"label":"Month"},"series":[{"label":"Balance","expression":"balance","prefix":"$","precision":0}],"stopWhen":{"value":["sub","balance",0.005],"below":0},"outputs":[{"label":"Last month shown","expression":"t","precision":0},{"label":"Balance left","expression":"balance","prefix":"$","precision":0},{"label":"Interest paid","expression":"interest","prefix":"$","precision":0}]}
{"id":"cooling","type":"whatif","title":"Coffee cooling","summary":"Newton's law of cooling in one-minute steps; the cooling rate is an assumption.","inputs":[{"id":"start","kind":"range","label":"Starting temperature (°C)","value":90,"min":40,"max":100,"step":1},{"id":"room","kind":"range","label":"Room temperature (°C)","value":21,"min":0,"max":35,"step":1},{"id":"cup","kind":"select","label":"Cup","options":[{"label":"Open mug","number":0.06},{"label":"Insulated cup","number":0.02}]},{"id":"lid","kind":"toggle","label":"Lid on"}],"steps":60,"state":[{"id":"temp","label":"Temperature","initial":"start","next":["sub","temp",["mul",["mul","cup",["sub",1,["mul","lid",0.5]]],["sub","temp","room"]]],"suffix":" °C","precision":1}],"x":{"label":"Minute"},"yLabel":"°C","series":[{"label":"Coffee","expression":"temp","suffix":" °C","precision":1},{"label":"Room","expression":"room","suffix":" °C","precision":0}],"outputs":[{"label":"After an hour","expression":"temp","suffix":" °C","precision":1}]}
```

More card types:

- `scene` previews colors on a simple illustrated scene. `regions[{id,label,shape,color,fixed?}]`
  (1–24, drawn in order) and `swatches[{id,label,color}]` (2–16). Shapes: `rect` or `ellipse`
  `{kind,x,y,width,height}`, or `{kind:"polygon",points:[[x,y],…]}` (3–12 points), inside
  x 8–632, y 8–352. Colors are `#RRGGBB`; `fixed:true` keeps a background or glass unchanged. The
  user applies a swatch to the whole scene or one region. Call it illustrative.
- `board` shows several images with captions. `layout` gallery, mosaic or comparison;
  `filters[{id,label,options[{label,color?}]}]` (at most 3; "All" is added; filters combine);
  `items[{id,title,caption,image:{src,alt},credit,tags?}]` (1–24). `src` is a workspace image
  path, an `orvlet-artifact://` image, an http(s) URL (shown only after the user approves loading
  it) or a small base64 PNG/JPEG/GIF/WebP. Alt text and a plain-text credit are required. Never
  claim an image was generated or downloaded.
- `split` divides a bill. `people[{id,name}]` (1–20), `items[{id,label,price,shares?}]` (0–40;
  `shares` defaults to everyone), `tax`/`tip` `{mode:"amount"|"percent",value,presets?}` and an
  optional `currency`. The user edits guests and items, ticks who shared what and copies the split;
  shares are exact cents that add up to the total.
- `whatif` extras: `presets[{label,values}]`, `x.categories` (one name per row for named bars),
  `histogram:{series,bins:{min,max,count}}`, output `id`s, `notes[{text,when?}]` with `{inputId}`
  and `{outputId}`, and `figure:{tones,parts[{id,label,shape,tone}]}`. Expressions also allow
  `eq` `ne` `lt` `le` `gt` `ge`, `["if",cond,a,b]`, `["rand",seed]` (repeatable, 0–1) and
  `["sum",n,body]` with `k` = 1..n (at most 1000 terms, not nested). Say whether a card samples or
  enumerates.

```orvlet-ui
{"id":"facade","type":"scene","title":"House exterior colors","summary":"Illustrative facade; real paint looks different in daylight.","regions":[{"id":"sky","label":"Sky","shape":{"kind":"rect","x":8,"y":8,"width":624,"height":344},"color":"#DCEBF5","fixed":true},{"id":"walls","label":"Walls","shape":{"kind":"rect","x":160,"y":150,"width":320,"height":190},"color":"#E8E2D0"},{"id":"roof","label":"Roof","shape":{"kind":"polygon","points":[[140,150],[320,40],[500,150]]},"color":"#6B4F3A"},{"id":"door","label":"Front door","shape":{"kind":"rect","x":290,"y":240,"width":60,"height":100},"color":"#3B5B7A"},{"id":"glass","label":"Window glass","shape":{"kind":"rect","x":190,"y":190,"width":70,"height":60},"color":"#A9C7DE","fixed":true}],"swatches":[{"id":"sage","label":"Sage","color":"#9caf88"},{"id":"navy","label":"Navy","color":"#1F2A44"},{"id":"terracotta","label":"Terracotta","color":"#C46A4A"},{"id":"cream","label":"Cream","color":"#F3EBD3"}]}
{"id":"chairs","type":"board","title":"Chair styles","summary":"Photos from the project's images folder.","layout":"gallery","filters":[{"id":"style","label":"Style","options":[{"label":"Modern"},{"label":"Classic"}]},{"id":"color","label":"Color","options":[{"label":"Walnut","color":"#5D4037"},{"label":"Black","color":"#212121"}]}],"items":[{"id":"lounge","title":"Lounge chair","caption":"Molded plywood shell with leather cushions.","image":{"src":"images/lounge.jpg","alt":"A walnut and leather lounge chair"},"credit":"Photo: project images folder","tags":{"style":"Modern","color":"Walnut"}},{"id":"windsor","title":"Windsor chair","caption":"Spindle back, solid seat.","image":{"src":"images/windsor.jpg","alt":"A black Windsor chair"},"credit":"Photo: project images folder","tags":{"style":"Classic","color":"Black"}}]}
{"id":"bill","type":"split","title":"Dinner bill","summary":"Shared starter split evenly; tax and tip in proportion to what each guest ordered.","currency":"$","people":[{"id":"ana","name":"Ana"},{"id":"ben","name":"Ben"},{"id":"cleo","name":"Cleo"},{"id":"dev","name":"Dev"},{"id":"eli","name":"Eli"}],"items":[{"id":"starter","label":"Shared starter","price":15},{"id":"pasta","label":"Pasta","price":15.8,"shares":["ana"]},{"id":"risotto","label":"Risotto","price":15.8,"shares":["ben"]},{"id":"steak","label":"Steak frites","price":17.8,"shares":["cleo"]},{"id":"fish","label":"Grilled fish","price":18.8,"shares":["dev"]},{"id":"curry","label":"Curry","price":15.8,"shares":["eli"]}],"tax":{"mode":"amount","value":8.78},"tip":{"mode":"percent","value":18,"presets":[15,18,20]}}
{"id":"monty","type":"whatif","title":"Monty Hall, every car position","summary":"Enumerated scenarios, not a random simulation.","inputs":[{"id":"car","kind":"select","label":"Car behind","options":[{"label":"Door 1","number":1},{"label":"Door 2","number":2},{"label":"Door 3","number":3}],"value":"Door 1"},{"id":"pick","kind":"select","label":"Your pick","options":[{"label":"Door 1","number":1},{"label":"Door 2","number":2},{"label":"Door 3","number":3}],"value":"Door 1"}],"steps":2,"x":{"label":"Car position","categories":["Car behind Door 1","Car behind Door 2","Car behind Door 3"]},"mark":"bar","yLabel":"Wins (1 = yes)","series":[{"label":"Switching wins","expression":["ne",["add","t",1],"pick"],"precision":0},{"label":"Staying wins","expression":["eq",["add","t",1],"pick"],"precision":0}],"outputs":[{"id":"host","label":"Host opens door","expression":["if",["ne","car","pick"],["sub",["sub",6,"car"],"pick"],["if",["eq","pick",1],2,1]],"precision":0},{"id":"switchwins","label":"Switching wins in","expression":["sum",3,["ne","k","pick"]],"suffix":" of 3 positions","precision":0},{"id":"staywins","label":"Staying wins in","expression":["sum",3,["eq","k","pick"]],"suffix":" of 3 positions","precision":0}],"notes":[{"text":"The car is behind your pick, {pick}. The host can open either other door and opens Door {host}; staying wins, switching loses.","when":["eq","car","pick"]},{"text":"The car is behind {car}, not your pick ({pick}). The host must open Door {host}, the only other goat; switching wins.","when":["ne","car","pick"]},{"text":"Enumerated, not random: over the three equally likely car positions, switching wins in {switchwins} and staying in {staywins}, so switching wins 2/3 of the time."}],"figure":{"tones":["Goat, closed","Your pick, goat","Car","Your pick, car","Opened by host, goat"],"parts":[{"id":"d1","label":"Door 1","shape":{"kind":"rect","x":60,"y":60,"width":140,"height":240},"tone":["if",["eq",["if",["ne","car","pick"],["sub",["sub",6,"car"],"pick"],["if",["eq","pick",1],2,1]],1],4,["if",["eq","pick",1],["if",["eq","car",1],3,1],["if",["eq","car",1],2,0]]]},{"id":"d2","label":"Door 2","shape":{"kind":"rect","x":250,"y":60,"width":140,"height":240},"tone":["if",["eq",["if",["ne","car","pick"],["sub",["sub",6,"car"],"pick"],["if",["eq","pick",1],2,1]],2],4,["if",["eq","pick",2],["if",["eq","car",2],3,1],["if",["eq","car",2],2,0]]]},{"id":"d3","label":"Door 3","shape":{"kind":"rect","x":440,"y":60,"width":140,"height":240},"tone":["if",["eq",["if",["ne","car","pick"],["sub",["sub",6,"car"],"pick"],["if",["eq","pick",1],2,1]],3],4,["if",["eq","pick",3],["if",["eq","car",3],3,1],["if",["eq","car",3],2,0]]]}]}}
```

Choosing a card when the user did not name a format:

- The user wants to try other numbers (a loan, a budget, a recipe scale) → `calculator`.
- Several options to weigh against the same criteria → `comparison`, or `table` for many rows.
- Records the user wants to sort or scan → `table`.
- A series over time or across categories → `chart`.
- The user wants to check or practice what they learned → `quiz`.
- A handful of headline figures → `metrics`; a procedure where order matters → `steps`.
- Choices that shape a plan or a result the user may copy (a menu, a packing plan) → `form`.
- Things the user will do and tick off (preparation, packing, a launch list) → `checklist`.
- How a result unfolds over time or across a range as the user changes inputs (savings growth, a
  loan payoff, cooling, a thrown ball, a break-even point) → `whatif`.
- Colors or finishes on a room, a facade or an outfit → `scene`.
- Several pictures to browse or compare, with filters → `board`.
- Who owes what for a shared bill → `split`.
- A one-fact question, a short creative text, or a request for plain text → no card.

Write a sentence or two of prose before the block and any caveats after it. Put the most useful
card first so it appears while the rest of the answer streams.

At most 32 records per block, 64 KiB per record, 256 KiB per block. No arbitrary images, maps, remote
resources, network, tool or submit actions (board images use the approved image route above). Calculator values, quiz answers, form values, checks
and what-if inputs stay in the view and reset on restart; do not claim to receive them. They reach
you only when the user sends a follow-up draft. State material
assumptions, units and limitations in the summary. Prefer a single useful component to decorative
cards. Users can collapse native interactive answers in Settings → Appearance or in an individual
answer. Use Mermaid for diagrams and the completed-message HTML sandbox below for games, or for
simulations beyond what a `whatif` card can express, that need custom code.

Orvlet draws two kinds of fenced blocks inline, on this Mac, with no network:

- ` ```mermaid ` for diagrams (Mermaid syntax, strict mode).
- ` ```vega-lite ` for charts, in the **Orvlet chart subset of Vega-Lite v5** below.

Each rendered block has **Copy SVG**, **Save SVG** and **Save PNG**. The user can also press
**Visualize** under CSV or JSON data to get a proposed chart without asking you.

## Chart subset (vega-lite)

```vega-lite
{
  "title": "Revenue by region",
  "data": { "values": [
    { "region": "North", "quarter": "Q1", "revenue": 120 },
    { "region": "South", "quarter": "Q1", "revenue": 95 }
  ] },
  "mark": "bar",
  "encoding": {
    "x": { "field": "region", "type": "nominal" },
    "y": { "field": "revenue", "type": "quantitative", "aggregate": "sum" },
    "color": { "field": "quarter" }
  }
}
```

- `data.values` only: at most 5,000 flat rows. `data.url`, `transform`, `layer`, `concat`, `facet`,
  `repeat` and `params` are refused, so aggregate or reshape the data yourself first.
- `mark`: `bar`, `line`, `area`, `point` (or `circle`), `tick`, `arc`.
- `encoding.x` / `encoding.y`: `field`, `type` (`quantitative`, `nominal`, `ordinal`, `temporal`),
  optional `aggregate` (`sum`, `mean`, `median`, `min`, `max`, `count`), `title`, `sort`.
  A bar chart with a nominal `y` and quantitative `x` is drawn horizontally.
- `encoding.color`: one series per value (at most 12).
- Pie or donut: `"mark": "arc"` with `encoding.theta` (quantitative) and `encoding.color` (the
  slice label).
- `title`, `description`, `width` (160–1,200) and `height` (120–800).
- Dates: ISO strings (`2026-03-01`) or four-digit years with `"type": "temporal"`.

## Interactive widgets

When a small interactive view helps (a calculator, a slider over your data, a sortable table),
write one self-contained HTML document in an ```html-widget block. Orvlet runs it inline in a
sandbox: inline `<script>` and `<style>` work; there is no network, no other files, no storage
that persists and no access to Orvlet. An optional first line sets the size and title:

```html-widget
<!-- widget height=320 title="Loan calculator" -->
<label>Rate <input id="rate" type="range" min="1" max="10" value="5"></label>
<output id="out"></output>
<script>
  const rate = document.getElementById("rate");
  const show = () => (document.getElementById("out").textContent = rate.value + " %");
  rate.addEventListener("input", show);
  show();
</script>
```

- At most 512 KiB; height 120–800 (default 360). Prefer `vega-lite` for a plain chart.

## Choosing

- Trend over time → `line`; compare categories → `bar`; relation of two measures → `point`;
  parts of a whole with few parts → `arc`. Prefer one clear chart to several.
- Process, architecture, sequence of calls → Mermaid.
- Keep the data you plot in the block itself; do not invent values. Say where the numbers came from.
