# Inline visualization and the autovisualiser

Native progressive answer cards are specified in [intelligent-answers.md](intelligent-answers.md).
They use the `orvlet-ui` format; the chart, diagram and HTML widget behaviors below remain separate.

The model can answer with a chart or a diagram that renders in the transcript, and the user can
turn tabular data from a tool result or an answer into a chart with one click. Everything renders
locally: no library is fetched from a CDN, no chart service is called, and a rendered chart or
diagram cannot reach the network.

## What the model writes

- **Diagrams**: a fenced code block with the language `mermaid` (unchanged; Mermaid runs with
  `securityLevel: "strict"`).
- **Charts**: a fenced code block with the language `vega-lite` (aliases `vegalite`, `vl`,
  `chart`) whose body is a JSON object in the **Orvlet chart subset of Vega-Lite v5**:
  - `data.values`: an array of at most 5,000 flat objects (strings, finite numbers, booleans or
    null). `data.url`, named datasets, `transform`, `layer`, `concat`, `facet`, `repeat`, `params`
    and `selection` are refused with a plain message, so a chart can never name a URL.
  - `mark`: `bar`, `line`, `area`, `point`, `circle`, `tick`, `arc`, `radar` or `radial` (a string or
    `{ "type": … }`). Any other mark is refused with `mark must be …` listing these.
  - `encoding.x`, `encoding.y`: `{ field, type, aggregate?, title?, sort?, timeUnit? }` with `type`
    `quantitative`, `nominal`, `ordinal` or `temporal` and `aggregate` `sum`, `mean`, `average`,
    `median`, `min`, `max` or `count` (`count` needs no field).
  - `encoding.color`: `{ field, type?, title? }` (one series per value, at most 12).
  - `encoding.theta` (and optionally `encoding.color`) for `arc` (pie/donut, at most 12 slices).
  - Row 1953 shapes. **Horizontal bar**: `bar` with a discrete `y` and a quantitative `x`.
    **Stacked bar**: `bar` with `"stack": true` (or `"zero"`) on the quantitative channel and an
    `encoding.color`; positive values stack up from zero and negative ones down. Other stack modes
    and stacking on other marks are refused. **Radar**: `radar` with a category `x`, a quantitative
    `y` (aggregated per category and `color` series) and at least 3 and at most 24 categories.
    **Radial** (gauge / progress ring): `radial` with `encoding.theta` (aggregated; one ring per
    `color` value, at most 6) and an optional top-level `max` (a positive number, default 100) that
    fills the ring.
  - `title`, `description`, `width` (160–1,200) and `height` (120–800); other keys are ignored.
- The model learns the subset from the bundled `data-visualization` skill
  (`apps/orvlet-cli/packages/orvlet-guide-plugin/skills/data-visualization/SKILL.md`).

## Rendering (renderer, `packages/ui/src/visualization/`)

- `chartSpec.ts` parses and validates the JSON (runtime-validated; size limit 1 MiB of source) and
  returns a normalized chart or an error message. It never evaluates expressions.
- `renderChartSvg.ts` is a pure function from a normalized chart and a palette to an SVG string.
  All text is XML-escaped; the SVG has no scripts, no `foreignObject`, no links and no external
  references. Colors come from the theme tokens resolved to plain `rgb()` values.
  Category axis labels are clipped to 16 characters; when that would make different labels look
  the same, each keeps its start and end instead ("Car behi…Door 1"), since the end is where they differ.
- **Accessible data table (row 1953).** Every drawn chart is followed by a visually hidden
  element with ARIA `table` roles (label, column headers, at most 200 rows; not a `<table>`, so Markdown table counts are unaffected) with the same aggregated values the image
  shows, because the SVG is shown as an image. Chart colors come from the theme palette, light or
  dark; the radial track uses the palette grid color.
- **Sandbox.** Charts and Mermaid diagrams are shown through `<img src="blob:…">` of the SVG
  (`svgImage.ts`), never inserted into the application DOM. An SVG loaded as an image runs no
  scripts, loads no external resources (images, fonts, stylesheets) and cannot navigate, so even a
  diagram label crafted by a hostile page cannot run code or reach the network. The SVG is sized
  from its `viewBox` before it is shown.
- A chart that fails to validate shows the JSON as a code block with the reason above it (invalid
  JSON, usually a block still being written, shows only the source). A Mermaid diagram that fails
  to parse shows its source, as before. Blocks render once the message has finished streaming.
- Inline Mermaid diagrams sit in a viewport capped at `min(60vh, 480px)` (row 2236): a diagram
  shorter than the cap keeps its natural height, and a taller one is clipped to the cap with wheel
  zoom (toward the pointer) and drag pan. Zooming and panning transform only the image inside, so
  the block's height in the message never grows. The transform resets when the diagram changes.
- The Mermaid zoom dialog (**Open preview**, double-click) still inserts Mermaid's own SVG, which
  Mermaid sanitizes in `strict` mode, because its pan and zoom measure the SVG element. Charts never
  use it.
- **Diagram links (row 2554).** Mermaid stays in `strict` mode, so its own anchors never navigate.
  `click NODE href "url"` directives are read from the source (`mermaidLinks.ts`); only `http:`,
  `https:` and `mailto:` destinations survive, normalised the way a browser resolves them (punycode
  hosts, escaped spaces), and listed under the diagram. Choosing one opens a confirmation dialog that
  shows that real URL; only **Open link** calls `platform.openExternal`, **Cancel** does nothing.
  Scripts, callbacks and other schemes are dropped. Copy, download, fullscreen and pan/zoom are
  unchanged.
- Both blocks keep the existing render budget (`mermaidRenderBudget.ts`) for very large sources.

## HTML widgets

The model can also write a small self-contained HTML page that renders inline, in the transcript,
inside the artifact sandbox.

- **What the model writes**: a fenced code block with the language `html-widget` (alias
  `widget`). The body is one HTML document (at most 512 KiB) with inline `<script>` and `<style>`.
  An optional first line `<!-- widget height=<120–800> title="…" -->` sets the height (default 360)
  and the title. It cannot reference other files, and a remote `src`/`href` is not loaded (the
  sandbox cancels every request that is not the widget's own document). The `data-visualization`
  skill documents it.
- **Where it runs**: only in assistant message text (`ConversationRowView` provides the widget
  scope), and only once the message has finished streaming. The same block in tool output,
  Markdown files, previews or a streaming message is shown as HTML source.
- **Rendering** (`packages/ui/src/visualization/HtmlWidgetBlock.tsx`, `htmlWidget.ts`): the
  renderer mounts the body as a one-file artifact version through the existing
  `IArtifactPlatform.mount` (`entry: "index.html"`, version hash = SHA-256 of the canonical
  manifest, `scopeKey: "w-" + <24 hex of SHA-256 of the workspace key and task id>`, so widgets have
  their own origin, separate from the task's artifacts and from other tasks and workspaces) and
  shows it in a `<webview partition="persist:orvlet-artifacts">` of the given height and the
  transcript width. Everything in `specs/artifacts.md` "Serving" applies unchanged: the artifact CSP
  (no remote script, style, font, frame or connection), the partition's request filter, blackhole
  proxy and WebRTC policy, no preload, no bridge, no Node, no popups, no navigation, denied
  permissions. No CDN approval is offered for widgets. Widget code never runs in the Orvlet
  interface: the renderer never inserts the HTML into its own DOM and never evaluates it.
- **Budget**: at most 6 widgets run at once in a window. A further widget shows **Run widget**;
  pressing it stops the widget that started first. **Stop** removes a widget's webview.
- **Header actions**: **Console** (the widget's console messages, captured like an artifact's,
  `specs/artifacts.md` "Console", with the error and warning count), **Reload**, **Stop**,
  **Show source** and **Save HTML…** through `IPlatformService.saveFile`.
- **Where it does not run**: in web builds and anywhere without the desktop artifact platform the
  block shows its source with "Widgets run in the desktop app, in a sandbox without network
  access". A body over the limit shows its source and the reason. A widget shown as source is
  highlighted as HTML.

## Export

- The block header of a rendered chart or diagram, and the header of a Visualize panel, have
  **Copy SVG**, **Save SVG** and **Save PNG**. PNG is drawn from the same SVG
  image onto a canvas at 2× scale (at most 4,096 px on a side). Saving goes through
  `IPlatformService.saveFile` (the native save dialog); nothing is written without it. In a browser
  without `saveFile` the actions fall back to an `<a download>` of a `blob:` URL.
- Export never includes anything but the rendered SVG (no source file paths, no metadata).

### Keep a visual (row 1850)

Each rendered chart or diagram also offers, in `SvgExportActions`:

- **Copy as image**: the PNG drawn as above is written to the clipboard as `image/png`
  (`ClipboardItem`); a window without image clipboard support shows the error toast.
- **Download as SVG** (the former Save SVG) and **Download as HTML**: both go through the native
  save dialog. The HTML is a standalone page (`visualHtmlDocument`, `visualKeep.ts`) that holds the
  SVG as an `<img>` data URL, so the page runs no script and loads no resource.
- **Save as artifact**: shown in a desktop window with an open task. The task's Host
  (`IArtifactService.createVisualArtifact`) checks that the workspace is the task's own project,
  writes the HTML once and exclusively as `<project>/artifacts/<title>[-n].html` (never overwriting,
  refusing a linked `artifacts` folder), captures it as version 1 and the pane opens it as an
  ordinary artifact tab, so it has the artifact versions, star, restore and export of
  `specs/artifacts.md`. Remote workspaces are saved on their remote Host.

## Autovisualiser

- `autoVisualize.ts` detects tabular data in text:
  - CSV or TSV (a header row and at least 2 data rows with the same column count; quoted fields per
    RFC 4180), at most 5,000 rows and 50 columns are read;
  - a JSON array of at least 2 flat objects, or an object whose single array property holds them.
- It infers a column type (number, date, category) and proposes a chart **without a model call**:
  - a date or year-like column + numeric columns → `line` (up to 6 series, one per numeric column);
  - a category column (≤ 60 distinct values) + one numeric column → `bar` (summed per category);
  - two numeric columns and no category → `point` (scatter);
  - one numeric column only → `bar` of the values by row number.
  When nothing fits (no numeric column, or only identifiers) it offers nothing.
- Where **Visualize** appears (a quiet ghost button; nothing renders until it is pressed):
  - under any finished tool result whose output text contains a table (Bash, Read of a `.csv`,
    `.tsv` or `.json` file, MCP tools, WebFetch, ...), except tools that only write or plan (Write,
    Edit, ApplyPatch, CreateDocument, todo, plan, agent and workflow tools);
  - under an assistant code block whose language is `csv`, `tsv` or `json`.
- Pressing it renders the proposed chart inline below, with **Show spec** (the generated
  `vega-lite` JSON, copyable, so the user can paste it into a message and edit it) and **Hide**.
  The proposal is deterministic for the same text.

## Ownership and failure semantics

- Everything above is renderer state (memory only). The transcript is unchanged: a chart is its
  fenced code block, and a visualized tool result is not written back anywhere.
- A detection or render failure never breaks the message; it falls back to the text.
- A Mermaid block whose source fails to parse is shown as an invalid diagram, not as a plain
  code block (row 2174): the source stays visible with a short "could not be rendered" note and
  the parser's first error line above it. While a reply is still streaming, an incomplete
  diagram passes through this state and is replaced by the diagram as soon as a render
  succeeds. In a conversation the invalid block also offers **Ask the agent to fix this
  diagram**; it places an editable draft containing the parser error and the source in the
  composer, asking the agent to fix the syntax and send the corrected diagram. Nothing is sent
  until the user sends it, and the button is absent outside a conversation (Settings previews,
  artifacts). The next agent turn therefore receives the syntax error and retries.

## Verification

- `packages/ui/test/chartSpec.test.ts`: subset validation (refused `data.url`, transforms, too many
  rows, unknown marks), normalization, SVG output (escaped text, no script, no external reference,
  viewBox size), aggregation, arc slices.
- `packages/ui/test/autoVisualize.test.ts`: CSV/TSV/JSON detection, quoted fields, type inference,
  the proposal rules and "nothing to offer" cases.
- `packages/ui/test/htmlWidget.test.tsx`: header parsing (height bounds, title, aliases), size
  limit, the mount request (one file, canonical version hash, widget scope key distinct per task
  and workspace), the live-widget budget, and the rendered block: a webview in the artifact
  partition with the widget's own origin and no script in the Orvlet DOM; Stop and Run; source
  only without a scope, while streaming, or without the desktop artifact platform.
- Real app (isolated profile, scripted fake model): a `mermaid` block and a `vega-lite` block render
  as images in the transcript; a Bash result with CSV shows **Visualize**, which renders a chart; an
  `html-widget` block renders inline in a sandboxed webview, its `fetch("https://example.com")`
  fails, and its console error appears under it.
