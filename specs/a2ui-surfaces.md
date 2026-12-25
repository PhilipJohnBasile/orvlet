# A2UI surfaces from external agents

Status: implemented 2026-10-20 (proposal D of
`docs/parity-workstreams/receipts/thesys-openui-review-20261020/README.md`, owner decision
2026-10-20: "rebuild it as ours").

## Scope and sources

[A2UI](https://a2ui.org/) is an open, declarative protocol (Apache-2.0) in which an agent describes a
user interface as JSON messages over a component catalog and the client renders it with its own
native widgets. Orvlet implements its **own** validator, data-model reducer and renderer from the
public specification pages, retrieved 2026-10-20:

- message format: <https://a2ui.org/specification/v0.9-a2ui/> (version string `v0.9`);
- basic catalog: <https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json>;
- common types: <https://a2ui.org/specification/v0_9/common_types.json>;
- MCP transport: <https://a2ui.org/guides/a2ui_over_mcp> (embedded resource, MIME type
  `application/json+a2ui`; Google's MCP Apps post writes `application/a2ui+json`, and both are
  accepted).

No A2UI or third-party renderer code is copied, vendored or installed, and no npm dependency is
added. The Thesys `@openuidev/a2ui` profile is not used (it carries a different language and does not
interoperate with ordinary A2UI agents). No remote code, script, style, font or frame is ever loaded.

## Where surfaces come from

A surface renders only from these three places. All three use the same pure parser and renderer.

1. **MCP tool results.** When an MCP tool result has a content block
   `{type: "resource", resource: {mimeType, text}}` with one of the two A2UI MIME types, the agent
   runtime copies the text (a JSON array of messages, one message object, or one message per line) into
   the bounded `a2uiMessagesJson` field of the `mcp_tool` result display (at most 64 KiB; a larger
   payload is replaced by a marker, and the card says it was too large). The MCP tool row draws the
   surface below the row, labelled **From <server>**. The model still receives the resource text as
   before; nothing extra is sent to the model.
2. **ACP agents.** An `agent_message_chunk` whose content is a resource block with an A2UI MIME type is
   turned into assistant text holding an ```` ```a2ui ```` fence with the resource text, so it is
   persisted like any answer text and drawn by rule 3.
3. **`a2ui` fences in assistant answers.** A fenced code block with info string `a2ui` in an assistant
   row (the existing assistant scope: `workspaceIdentity?.trim() || workspacePath`, session, row) is
   drawn as a surface labelled **From this answer**. Anywhere else (user messages, files, previews,
   tool output) the fence stays source code.

## Messages (v0.9)

Each message is an object with `"version": "v0.9"` and exactly one of:

- `createSurface {surfaceId, catalogId, theme?, sendDataModel?}`;
- `updateComponents {surfaceId, components}`;
- `updateDataModel {surfaceId, path?, value?}` (JSON Pointer, default `/`; no `value` removes the key);
- `deleteSurface {surfaceId}`.

Messages are applied in order to a local surface table. A message for an unknown surface, an unknown
key, another version (for example v0.8 `surfaceUpdate`/`beginRendering`) or a malformed message is
skipped with a visible note naming the message index and the reason; later valid messages still
apply. Only the basic catalog id above is accepted; a surface naming another catalog is shown as
"This surface uses catalog <id>, which Orvlet does not render" with no components. `theme` is ignored
(Orvlet's tokens always apply). `sendDataModel: true` is accepted but ignored and the surface states
"Orvlet does not send this surface's data back to the agent". A surface is drawn when its component
`root` exists.

**Limits.** 256 KiB of source, 200 messages, 8 surfaces, 200 components per surface, child depth 24,
200 rows per template list, 2,000 characters per resolved string, data model 64 KiB serialized and
depth 16, 16 tabs, 50 choice options, 8 checks per component, function nesting depth 8. Anything over
a limit is refused with a note; nothing is truncated silently.

## Versions: v1.0 and v0.8 (row 1958)

Orvlet's parser reads three dialects and detects the version **per message**, so a stream may mix them
(each surface keeps the dialect of the message that created it). The public pages used, retrieved
2026-10-29: <https://a2ui.org/specification/v1.0-a2ui/> (candidate; `"version": "1.0"`),
<https://a2ui.org/specification/v0.8-a2ui/> and its standard catalog
(<https://a2ui.org/specification/v0_8/standard_catalog_definition.json>).

| `version` | Detected as | Keys |
| --- | --- | --- |
| `"v0.9"` | v0.9 | as above |
| `"1.0"` (also `"v1.0"`) | v1.0 | `createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`, `callRendererFunction`, `agentFunctionResponse` |
| absent (v0.8 messages carry no version) | v0.8 | `surfaceUpdate`, `dataModelUpdate`, `beginRendering`, `deleteSurface` |
| anything else | refused | note "Unsupported A2UI version …"; an explicit `"v0.8"` string is not a v0.8 message and is refused |

Every refusal note names the **field path** inside the message, for example
`updateComponents.components.3.text.@foo: unknown directive` or
`surfaceUpdate.components.1.component: needs exactly one component type`.

**v1.0.** `createSurface` may carry `components` and `dataModel`, applied in that order right after the
surface exists (one message, same limits, same visible notes). Dynamic values use `{"@path": "/p"}` and
`{"@call": "fn", "args": {...}}`; both are translated to the internal binding model. A key `@@x` in a plain
object means the literal key `@x`; any other key starting with a single `@` is refused with its path.
`updateDataModel` needs `value`; `null` removes the key. Creating an existing `surfaceId` is refused
(`INTEGRITY_ERROR`). Component ids follow UAX #31 (`[\p{XID_Start}_]\p{XID_Continue}*`); the name
`Surface` is reserved. Every component resolves its catalog from its own `catalogId`, else the surface
default; with neither it is not drawn ("has no catalog"). A component whose catalog is not the v1.0 basic
catalog shows a placeholder naming the catalog; components of the basic catalog on the same surface still
render (mixed catalogs). `{"@call": "@index", "args": {"offset": n}}` and `${@index(offset: n)}` in
`formatString` give the innermost template index (outside a template the call yields nothing). `\${` in
`formatString` is a literal `${` in every dialect.

**callRendererFunction.** Orvlet never transmits anything to an agent, so the parser computes the
`rendererFunctionResponse` that *would* be returned and keeps it in the document (`functionResponses`); the
surface shows "Answered N function calls locally; responses are not sent." Only local pure functions of
the basic catalog are answered (`required`, `regex`, `length`, `numeric`, `email`, `formatString`,
`formatNumber`, `formatCurrency`, `formatDate`, `pluralize`, `and`, `or`, `not`), against the agent's data
model of the named surface (or an empty model). An unknown surface, catalog, function, `openUrl`, or a
function without a result yields `error {code: INVALID_FUNCTION_CALL | EXECUTION_ERROR, message}`.
`agentFunctionResponse` is noted as unused.

**v0.8.** Translated to the same internal model: `surfaceUpdate` creates the surface implicitly (standard
catalog) and stores translated components; `dataModelUpdate` converts the `contents` adjacency list
(`valueString|valueNumber|valueBoolean|valueMap`; a map whose keys are `0..n-1` becomes an array) and merges
each key at `path`; `beginRendering {surfaceId, root, catalogId?}` sets the root component (a surface is not
drawn before it) and a catalog other than the standard one makes the surface unsupported. `BoundValue`
(`literalString|Number|Boolean|Array`, `path`) maps to a literal or `{path}`; both together also write the
literal to that absolute path. Component mapping: `Text.usageHint→variant`, `Image.altText→description`,
`Row/Column.distribution→justify`, `children.explicitList/template{dataBinding}`, `Tabs.tabItems→tabs`,
`Modal.entryPointChild/contentChild→trigger/content`, `Button.primary→variant` and `action{name,
context[]}→action.event`, `TextField.text/textFieldType→value/variant`, `MultipleChoice→ChoicePicker`,
`Slider.minValue/maxValue→min/max`. A missing `surfaceId` means surface `default`.

**Limits.** Same limits for all dialects; the first 200 *source* messages are read. A plain object whose
only key is `path` (or that has a string `call`) cannot be used as a literal value in any dialect because
the internal model reads it as a binding. `applyA2uiMessages` stays strict v0.9; `readA2uiDocument` reads all
three dialects.

**Acceptance (1958).** Shared tests: version detection incl. mixed streams, v1.0 single-message surface,
`@path/@call/@index`, `@@` escapes, refusals with field paths, duplicate surface, per-component catalog
resolution and placeholders, `callRendererFunction` responses and errors, v0.8 translation of a full
fixture (components, data model, template list, action context, MultipleChoice), v0.8 refusals. The two
checked-in wire fixtures read by `a2ui-version-fixtures.test.ts` are
`packages/shared/test/fixtures/a2ui/v1.0-session.json` (createSurface with components+data,
updateComponents, updateDataModel, deleteSurface) and
`packages/shared/test/fixtures/a2ui/v0.8-session.json` (surfaceUpdate, dataModelUpdate, beginRendering,
deleteSurface). UI test: a v1.0 and a v0.8 surface render with Orvlet controls.

Before this run: no live agent emitting these dialects and no real Electron app; the v1.0 pages remain a
candidate spec retrieved 2026-10-29, so field details may still change.

**Executed (2026-10-30, installed app).** `tests/fixtures/a2uiVersions-real-app.row1958.mjs` against `/Applications/Orvlet.app` with a disposable home and a loopback scripted
model: two real MCP resources (`tests/fixtures/a2ui-w28-mcp-server.mjs`) reached the app's own agent
runtime. The v1.0 surface rendered `createSurface` components and data, per-component catalogs with a
foreign placeholder beside basic components, an `@@` escape, an `updateDataModel` change, a visible
per-message note, and two local `callRendererFunction` responses (one value, one refused `openUrl`).
The versionless v0.8 stream translated `surfaceUpdate`/`dataModelUpdate`/`beginRendering` into a
working surface (field, choice, action draft). Screenshots and `report.json` are under
`docs/parity-workstreams/receipts/w28-20261030/1958/`. The model is scripted; no model-quality claim.

## Media and consented remote images (row 1959)

**Images.** Classification is pure (`packages/shared/src/a2ui/media.ts`). `data:` images are drawn as
before. A remote image must be `https`, at most 2,000 characters, without credentials, on a public DNS
name: IP literals, single-label names and local-network suffixes (`.local`, `.internal`, `.lan`, …) are
refused even with consent ("Images are not loaded from IP addresses or local-network names."). A remote
image whose host is **not** allowed shows the placeholder with the host name and a button
**Allow images from <host> in this workspace**; the text beside it says that any address on that host the
agent chooses will be requested and can carry data from the conversation. Pressing it stores the host.
An allowed host's images are drawn with `referrerPolicy="no-referrer"`, lazy loading and the host named
under the image with **Stop allowing**; revoking removes the host and the placeholder returns at once. If
loading fails (offline, blocked, 404) the placeholder says "Image unavailable (<host>)". The restricted
profile (`specs/restricted-profile.md`) and Work offline still apply: a host the profile does not allow shows
"blocked by the restricted profile" with no allow button, and Main cancels the request regardless. Without a
conversation scope (no workspace key) nothing can be allowed.

**State ownership.** The allowed hosts are a per-workspace record in the existing per-workspace window-storage
file of the answer-card state owner (`visualization/answerCardStateStorage.ts`, one file per
`workspaceIdentity?.trim() || workspacePath`), under the reserved address
`{taskId: "workspace", rowId: "a2ui-media", key: "imageHosts"}`; it is not tied to a conversation, so deleting a
conversation keeps it and nothing else reads it. No new store, storage key, service or IPC channel. At most 50
hosts; invalid entries are dropped on read. It is window storage, not Host settings: another window or a remote
host does not see it.

**Video and AudioPlayer.** `data:` media of a supported type (the MIME types of
`packages/shared/src/media-preview.ts`, up to 700,000 characters) plays in a native element with `controls`,
`preload="metadata"`, no autoplay. A project file (a relative or absolute path with a playable extension) is read
only through `fileService.readMediaPreview({path, withinRoot: workspacePath})`, which refuses symlink and `..`
escapes and files over the preview limit, and is played from the returned bytes as a `data:` URL; it needs a
`workspacePath` in the scope (an answer fence or an MCP row has one). Remote and `file:` addresses are never
loaded and show "<name> is not shown in Orvlet" with the reason. Media never needs consent because nothing
remote is requested.

**Acceptance (1959).** Shared tests: URL classification (https only, credentials, IP literals, local names, long
addresses, data types), host normalization and bounded host lists. UI tests with the network replaced by a
throwing `fetch` and no real image loading: without consent the placeholder and button show the host and no
`<img>` exists; pressing allow renders an `<img>` with the exact `src`, `no-referrer`, host caption; revoke
removes it; the record survives a remount and is per workspace; refused hosts have no button; an
already-consented host under an active restricted profile shows "blocked by the restricted profile", no
image and no allow button; `data:` and project media render `controls`; project media is read with
`withinRoot`; remote media stays a placeholder.

Not run: a real Electron app loading an actual https image through the app window, the Work offline and
restricted-profile paths in that window, and playback of a project video/audio file. jsdom does not load
media, so those remain unproven in the row.

## The vegachart catalog (row 1952)

**What exists.** Orvlet already draws charts from the *Orvlet chart subset of Vega-Lite v5*
(`specs/inline-visualization.md`; `visualization/chartSpec.ts` validates, `renderChartSvg.ts` draws pure SVG
shown as a sandboxed image, `ChartBlock.tsx` adds the hidden data table). It is a bounded, local renderer: bar,
line, area, point/circle, tick, arc, radar and radial marks, at most 5,000 inline rows, no expressions and no
URL. No chart or Vega package is added or loaded for A2UI.

**Catalog.** The id `urn:orvlet:a2ui:catalog:vegachart:v1` (also any catalog id with a path or URN segment named
exactly `vegachart`, for example `https://example.com/vegachart/v1/catalog.json`) names a catalog that is the
basic catalog **plus** one component, `VegaChart`. Surfaces and components may use it as their default or
per-component catalog in every dialect; it is drawn wherever the basic catalog is. `VegaChart` on a component
that resolves to the basic catalog shows "VegaChart needs the vegachart catalog".

The catalog is a typed entry (`packages/shared/src/a2ui/catalogs.ts`): `A2UI_VEGACHART_CATALOG`
has the catalog id, a match for the id-or-segment rule, and one component contract
`{ name: "VegaChart", props: [{ name: "spec", required: true }] }`. The renderer asks the entry
(`a2uiCatalogSupportsComponent`) rather than hard-coding the name, and validates the component
props through `readA2uiVegaChartProps`, which refuses a missing or non-object/non-string `spec` with
the same named message. There is **no public A2UI vegachart catalog**: the id and the `spec`
property name are Orvlet's own definition (searched a2ui.org and GitHub on 2026-10-29), kept so a
future third-party catalog can be mapped without changing the renderer contract.

**Component.** `VegaChart { spec }`: `spec` is a Vega-Lite object, a JSON string of one, or a binding/function
resolving to one in the data model. It goes through exactly the validation of inline charts, so a spec outside
the subset (unsupported mark, `transform`, `layer`, `facet`, `data.url`, `datasets`, a missing `data.values`,
more than 5,000 rows, over 1 MiB, unparseable) is **not** drawn: the card shows the named placeholder
"VegaChart is not shown: <reason>" and nothing is loaded. `$schema` and unknown keys are ignored, never fetched.
A drawn chart is the same SVG-as-image with its hidden data table; it has no interactivity and sends nothing.

**Acceptance (1952).** Shared tests: catalog recognition (exact id, named segment, lookalikes refused), the typed
entry's `VegaChart` component and required `spec` property, per-component support in v0.9, v1.0 mixed and v0.8, and
the props contract (object, string and binding accepted; missing, null and non-spec refused). UI tests (jsdom, which cannot prepare the SVG image, so the chart is asserted by its block and hidden data table): a bar chart from a literal spec, from a string and
from a data-model binding renders a chart block whose data table names the values;
`data.url`, `transform`, `layer`, an unknown mark, an oversized spec, bad JSON, a non-spec value and a missing spec each show the named placeholder with its reason, no
chart block and no `fetch`; `VegaChart` under the basic catalog shows the catalog message.

## Components (basic catalog)

Every component has `id` and `component`, optional `weight` (flex weight inside Row/Column) and
optional `accessibility` (`label` is used as the accessible name). Unknown properties are ignored,
because the catalog grows; unknown component names are refused.

| A2UI | Orvlet rendering |
| --- | --- |
| Text (`text`, `variant` h1–h5, caption, body) | Plain escaped text; h1 `text-ui-xl`, h2 `text-ui-lg`, h3–h5 `text-ui-base` with weight, caption `text-ui-sm text-foreground-subtle` |
| Image (`url`, `description`, `fit`, `variant`) | `data:` PNG/JPEG/GIF/WebP images up to 512 KiB are drawn. A remote `https` image loads only after the user allowed its host for this workspace ("Media and consented remote images" below); otherwise a placeholder shows the description and "Remote image not loaded" with the host name |
| Icon (`name` from the catalog list, or `{svgPath}`) | A lucide icon from a fixed mapping; `svgPath` and unknown names show a neutral dot (no model-authored SVG is drawn) |
| Row / Column (`children`, `justify`, `align`) | Flex row (wrapping) or column with the mapped alignment |
| List (`children`, `direction`, `align`) | A list; template children repeat for each item of the bound array |
| Card (`child`) | `bg-card` container at the next radius step |
| Tabs (`tabs[{title, child}]`) | The existing Tabs primitive; selection is local |
| Modal (`trigger`, `content`) | An inline disclosure: the trigger toggles the content below it (no overlay can be drawn by an agent) |
| Divider (`axis`) | A separator |
| Button (`child`, `action`, `variant`, `checks`) | The existing Button (primary → default, default → outline, borderless → ghost) |
| TextField (`label`, `value`, `variant` shortText/longText/number/obscured, `validationRegexp`, `checks`) | Input or textarea bound to `value` |
| CheckBox (`label`, `value`) | Checkbox bound to `value` |
| ChoicePicker (`options[{label,value}]`, `value`, `label`, `variant`, `displayStyle`, `filterable`) | Radio group (mutually exclusive) or checkbox group bound to the string list; `filterable` adds a filter box |
| Slider (`value`, `min`, `max`, `label`) | Native range input bound to `value` |
| DateTimeInput (`value`, `enableDate`, `enableTime`, `min`, `max`, `label`) | Native date, time or datetime-local input bound to `value` |
| Video, AudioPlayer (`url`, `description`) | A native `<video controls>` / `<audio controls>` for `data:` media or a project file; any other address shows "<name> is not shown in Orvlet" with the reason |
| Anything else | A placeholder "<name> is not shown in Orvlet" |

**Children.** `children` is a list of ids or a template `{componentId, path}`; inside a template a path
without a leading `/` is relative to the current item. A missing child shows "Missing component
<id>"; a cycle is refused at the repeated id.

**Dynamic values.** A literal, `{path}` (JSON Pointer, `~0`/`~1` escapes) or a function call
`{call, args, returnType?}`. Functions: `required`, `regex` (pattern at most 200 characters, input at
most 2,000; patterns with nested quantifiers or back-references are refused), `length`, `numeric`,
`email`, `formatString` (`${/path}` and `${relative}` interpolation; `${call(...)}` expressions are not
supported and are left as text), `formatNumber`, `formatCurrency` (ISO 4217 code), `formatDate`
(tokens `yyyy`, `MM`, `dd`, `HH`, `mm`, `MMM`, `EEE`, en-US), `pluralize` (en-US plural rules), `and`,
`or`, `not`. `openUrl` and any other function are never executed; an action that calls one shows
"This action is not available in Orvlet".

**Checks.** `checks[{condition, message}]` are evaluated against the current data model; failing
messages appear under the control, and a Button with a failing check is disabled.

## Data model and actions

Each surface has its own data model, kept in the answer interaction owner
(`useAnswerInteractionState`, keyed by the assistant scope or MCP tool-call id and the surface id), so
edits survive collapse and row virtualization and reset on restart, like other interactive answers.
Inputs write only to their bound path in that surface's model. Agent `updateDataModel` messages are
the starting model; local edits are layered on top.

A Button with `action.event {name, context}` never sends anything on its own. Pressing it prepares an
editable follow-up draft through the existing follow-up target (the conversation pane's composer
restore request; see "Follow-up drafts from answer choices" in `specs/intelligent-answers.md`):

```
A2UI action "<name>" from surface "<surfaceId>" (<source>), component "<id>":
<key>: <resolved value>
...
```

Only the action's own resolved `context` values are included (at most 16 entries, 500 characters
each); the rest of the data model is never forwarded. The user reviews and sends the draft. Where no
follow-up target exists (read-only views, previews), the button says the action is unavailable here.
A `functionCall` action runs only the local pure functions above and never changes anything outside
the surface.

## Untrusted framing

A surface is always drawn inside a bordered frame with the label **From <source>** and the note
"Agent-provided interface · shown with Orvlet controls · nothing is sent without you". The frame clips
its content (`overflow: auto`, `max-height` 32rem, `contain: content`), so a surface cannot cover
Orvlet controls, and no component can be positioned outside it. Text is rendered as React text
(escaped); no HTML, Markdown links, URLs, styles or event handlers from the agent are honored.
**View messages** shows the source and the per-message notes.

## Ownership and boundaries

The parser and reducer are pure (`packages/shared/src/a2ui/`), with no I/O. The renderer lives in
`packages/ui/src/a2ui/` and uses existing UI primitives and tokens. The runtime change is limited to
copying the bounded resource text into the MCP result display (CLI contracts and the v4 protocol
schema stay in sync) and the ACP text conversion. No new service, IPC channel, network access,
CommandInbox path or tool authority is introduced.

## Acceptance

- Shared tests: every message type, ordering, version and catalog refusals, JSON Pointer
  get/set/remove and escapes, templates with relative paths, every function, hostile input (prototype
  keys, cycles, oversized source, deep nesting, catastrophic regex patterns), limits.
- UI tests: each catalog component renders with Orvlet controls, two-way bindings, checks disabling a
  button, unknown and unsupported components as placeholders, remote images not loaded, action draft
  text and the absence of any send, `a2ui` fences in assistant scope only.
- Runtime tests: MCP display capture for both MIME types and the oversize marker; ACP conversion.
- A core test drives an original fixture MCP stdio server (`tests/fixtures/a2ui-fixture-mcp-server.mjs`)
  through Orvlet's MCP client and checks the captured display.
- Real Electron (isolated home, scripted loopback model calling the fixture tool): the surface renders
  in the MCP row, inputs bind, an action prepares a draft without a model request, light and dark
  screenshots in `docs/parity-workstreams/receipts/genui-native-20261020/`.

## Tool-card primitives (row 1950)

The basic catalog gains six Orvlet components so a tool card can compose richer answers than text and
inputs. They are drawn with existing components (`Tabs`, `Accordion`, `Badge`, `Alert`-style callout,
`Button`, `Input`, `Checkbox`) and Orvlet tokens only. Tabs (existing, `tabs[{title, child}]`), Modal (the
inline disclosure) and Image stay as specified above; the table below adds the rest. They are available in
every dialect and in the vegachart catalog wherever the basic catalog is drawn; under a catalog that is
not drawn they are placeholders like any component.

| Component | Properties | Rendering |
| --- | --- | --- |
| `Accordion` | `items[{title, child}]` (1–20), `multiple` (bool) | Radix accordion: one section open (collapsible) or several. Header buttons are keyboard operable (Enter/Space, arrows, Home/End); open sections are local UI state |
| `Carousel` | `slides[{child, title?}]` (1–20) | One slide at a time with Previous/Next buttons, "Slide n of m" status, and ArrowLeft/ArrowRight on the focused carousel; it never auto-advances |
| `Tag` (alias `Badge`) | `text`, `tone` neutral/info/success/warning/danger | The `Badge` primitive; text only, never interactive |
| `Callout` | `text`, `title?`, `tone` info/success/warning/danger (default info) | A bordered note (`role="note"`, `role="alert"` is never used) with the tone's token colours |
| `ToolImage` | `url`, `description` | Only a `data:` PNG/JPEG/GIF/WebP image up to 700,000 characters, or a **project file** (relative or absolute path ending `.png .jpg .jpeg .gif .webp`) read through `fileService.readMediaPreview({path, withinRoot: workspacePath})`, which refuses symlink and `..` escapes. Remote, `file:` and every other address is refused; there is no consent button for it |
| `DataTable` | `rows` (a `{path}` binding), `columns[{key, title, editable?}]` (1–12) | A table of the bound list of records, at most 200 rows. A column with `editable: true` draws an input per cell: text for a string, number for a number, checkbox for a boolean. A cell holding an object or list is shown read-only |

**Editable cell binding.** A cell at row *i*, column *key* writes only to the JSON Pointer
`<rows path>/<i>/<key>` of this surface's data model, through the same local-edit layer as every other
input (`useAnswerInteractionState`, "Reset values" restores the agent's rows). Nothing is sent to the agent
and no other path is written. A number cell keeps the previous value while the text is not a finite number.
Strings are cut at 2,000 characters. The key must match `^[A-Za-z0-9_.-]{1,64}$` and is never `__proto__`,
`constructor` or `prototype`.

**Refusal with a field path.** Misuse is never drawn partially. The component shows the placeholder
`<Name> refused: components.<id>.<field path>: <reason>` and nothing else, for example
`DataTable refused: components.grid.rows: must be a {path} binding to a list of records`,
`Accordion refused: components.acc.items.1.child: needs a component id`,
`ToolImage refused: components.pic.url: remote images are not loaded here`. Checked: wrong types, empty or
over-limit lists, unknown tone/enum values, missing text, non-string child ids, a `rows` that is not a path
or resolves to something other than a list, a row that is not a record (`components.grid.rows/3`), a duplicate or
forbidden column key, and, for `ToolImage`, any address that is not `data:` or a project image. Children of
Accordion and Carousel resolve through the same child rules as Row and Card (missing child, cycle, depth).
The validation is pure (`packages/shared/src/a2ui/primitives.ts`).

**State.** The open accordion sections, the carousel position and the selected tab live in the surface's
`ui` map (answer interaction owner); table edits live in its `values`. No new store, service or IPC.

**Acceptance (1950).** Shared tests: each component's valid shape, every refusal with its exact field path,
the cell pointer and forbidden keys, image classification. UI tests: Accordion toggles by keyboard Enter and
arrows, Carousel buttons and ArrowRight, tag/callout tones, DataTable edit writes `/list/1/qty`, survives a
remount, Reset restores, a non-binding `rows` is refused with its path, `ToolImage` renders a `data:` image,
reads a project file with `withinRoot`, and refuses a remote address with no `fetch`.

**Executed (2026-10-30, installed app).** `tests/fixtures/a2uiPrimitives-real-app.row1950.mjs` against `/Applications/Orvlet.app` with a disposable home, a loopback scripted model
and `tests/fixtures/a2ui-w28-mcp-server.mjs`: one real MCP result rendered Accordion, Carousel, Tag,
Callout, data: ToolImage and DataTable; Enter/ArrowDown, ArrowLeft/ArrowRight, typed cell edits,
Space-toggled checkbox and Reset all passed; three misuses showed their field paths; light and dark
backgrounds differed; the MCP call log had one entry. Screenshots and `report.json` are under
`docs/parity-workstreams/receipts/w28-20261030/1950/`. Not run: a real model choosing the tool, or
project-file images from a real conversation (covered by UI tests).

## The MCP catalog: controls that call the source server's tools (row 1951)

**Sources.** The A2UI MCP catalog (<https://a2ui.org/specification/v1_0/catalogs/mcp/catalog.json>,
retrieved 2026-10-29; the v0.9 catalog at `.../v0_9/catalogs/mcp/mcp_catalog.json` is described by the
A2UI documentation as declaring the functions `callMcpTool`, `jmespath`, `split`, `regexCapture`,
`regexReplace` and `updateDataModel` and no components). Orvlet reads the published v1.0 `callMcpTool`
signature (`args.name`, `args.arguments`, `args.targetDataPath`); the other signatures below are Orvlet's own
reading, because the v0.9 catalog document could not be fetched. The `McpApp` component of the v1.0 catalog
is **not** drawn here (placeholder; MCP Apps keep their own host, `specs/mcp-apps.md`).

**Catalog.** The ids `https://a2ui.org/specification/v0_9/catalogs/mcp/mcp_catalog.json`,
`https://a2ui.org/specification/v1_0/catalogs/mcp/catalog.json`, `urn:orvlet:a2ui:catalog:mcp:v1`, or any id with
a path/URN segment named exactly `mcp`, name a catalog that is the basic catalog **plus** the functions below. A
surface (or, in v1.0, a component or the call's own `catalogId`) must name it for any MCP function to run; the
pure functions are not available on other surfaces.

**Pure functions** (evaluated like the basic ones, no I/O). Each works on a string or on each string of a list
(at most 1,000 items of 16,000 characters) and gives no value when it cannot compute:
`jmespath {value, expression}` (a bounded JMESPath subset: fields, quoted fields, indexes, slices, `[*]`, `.*`,
`[]` flatten, filters with `== != < <= > >= && || !`, pipes, multi-select list/hash, literals, and the functions
`length keys values join contains starts_with ends_with to_string to_number reverse sort min max sum not_null
type`; expressions up to 300 characters and 200 nodes; written from the public grammar, no library),
`split {value, delimiter, limit?}`, `regexCapture {value, pattern}` (the capture groups of the first match, or the
whole match when the pattern has none; null when nothing matches) and `regexReplace {value, pattern,
replacement}` (all matches; `$1` style groups). Patterns pass the same safety check as `regex` (at most 200
characters, no back-references, no nested quantifiers).

**Actions.** A Button's `action.functionCall` may be:
- `callMcpTool {name, arguments?, targetDataPath?}`: one tool call; when `targetDataPath` is given the tool's
  result value (below) is written to that pointer;
- `updateDataModel {updates: [{path, value}]}` (or one `{path, value}`; at most 16): each `value` is evaluated
  after the call returns, and may be any dynamic value, including the pure functions above applied to a nested
  `callMcpTool` (which evaluates to the awaited result): for example
  `updateDataModel {updates:[{path:"/names", value: jmespath {value: callMcpTool {name:"list"}, expression:
  "structuredContent.items[*].name"}}]}`. Without a `callMcpTool`, it is a local write on the click.
At most **one** distinct `callMcpTool` per action (identical nodes are one call whose result several updates
read): each call is a separate approval, and one click never requests more than one. The result value is `{isError, text, structuredContent?}` (text parts joined, 16,000 characters;
`structuredContent` only when bounded JSON). An error result (including a denied or cancelled call) writes
nothing and the card says so. A write that produces no value (for example a failing expression) is skipped and
named in the status. Writes go through the same local-edit layer as inputs ("Reset values" restores the agent's
model); nothing is sent to the agent.

**Server binding and approvals.** The binding is established by the renderer, never by the surface: only a
surface drawn under an **MCP tool row** is bound, to that row's real server name (`display.serverName`, not its
label), and only while the row's conversation (task id) is known. Every other surface (answer fences, ACP
messages, previews, read-only views) has no server, so its MCP actions are refused. `args.server`, an Orvlet
extension, may be given but must equal the bound server. The call goes through
`IOrvletAgentService.callMcpAppTool({workspacePath, workspaceIdentity?, sessionId, serverName, toolName,
arguments})`, the existing MCP tool call path (`session/mcpApp/callTool`): the CLI hands it to the task's normal
executor, which applies the task's permission mode, saved rules and the prompt ("Approval needed in the task for
<server>: <tool>" is shown). The control never calls on its own: the call happens only inside the click handler,
with one call in flight per button. The card says "Runs <tool> on <server> when you press it, through this
task's tool approvals."

**Refusal with a field path.** A misused action is drawn disabled with
`Refused: action.functionCall.args.<field>: <reason>` and visible text, never silently: another server
(`args.server`), a surface that did not come from an MCP server, a surface that does not name the mcp catalog,
a missing or invalid tool name, unknown call arguments, non-object or oversized `arguments` (32 entries,
16 KiB, forbidden keys), a bad `targetDataPath`, a non-writable update path, more than one `callMcpTool`.

**State.** Written values live in the surface's `values` (answer interaction owner); the status line is local
UI state. No new store, service, IPC channel or tool authority.

**Acceptance (1951).** Shared tests: catalog recognition, every pure function, the JMESPath subset (valid and
invalid), planning with each refusal path, result shaping, finishing with writes/skips. UI tests with a fake
`callMcpAppTool`: nothing is called on render; a click calls exactly one tool on the bound server with the
resolved arguments and the result is written through jmespath/split/regexCapture/regexReplace/updateDataModel;
an error result writes nothing; a surface naming another server, an answer-fence surface and a non-mcp catalog
surface are refused with their path and call nothing; the MCP row passes the real server name, not its label.
Not covered without the real app: an actual approval prompt, denial and a real server round trip.
