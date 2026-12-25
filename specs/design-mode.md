# Design mode (chat beside a live canvas)

Ledger rows 2888-2897. Builds on the Design canvas (`specs/design-canvas.md`, row 760) and design systems
(`specs/design-systems.md`, row 1575). The experience follows Claude's design surface; no code was copied.
Everything is local: designs, design systems and exports never leave this Mac unless the user shares them.

## The loop

1. **Start.** The user picks Design in the composer, or the agent switches to it when the request is visual (a screen,
   a landing page, a deck, a social post). The window splits: chat on the left, live canvas on the right.
2. **Clarify, briefly.** If the request leaves something important open, the agent asks up to three short
   questions with options before drawing: who it is for, the look, and the main screens or sections. A fully
   specified request draws immediately. Never more than one round of questions.
3. **First draft fast.** The agent produces one complete, real-looking draft: real copy, real hierarchy and
   the active design system's tokens, with no lorem ipsum or grey boxes. It goes on the canvas as a frame at its
   device size (Desktop, Tablet, Phone, a 16:9 slide, or a social size).
4. **Iterate.** Each later chat message, pinned comment, direct edit or slider change makes a new revision of the
   current draft in place. Every revision is one undo step, and the history lists who made it (user or agent).
5. **Finish.** Export, or hand off to Code mode.

## Canvas interactions

- **Select.** Clicking an element selects it: an outline, its name (`Hero / Primary button`) and a small toolbar.
- **Direct edits (row 2890).** Double-click text to edit it in place. Drag to move, use the handles to resize, and
  press Delete to remove. Direct edits write to the design's source. The agent treats the edited state as the
  truth and never reverts a user edit unless asked.
- **Pinned comments (row 2889).** Comment mode (C) pins a numbered note to an element. Sending the comments asks
  the agent to apply each note to its element only. Each note shows open, applied (with the revision) or
  "needs you" (the agent asks a question). Notes persist with the design.
- **Generated sliders (row 2891).** For each draft the agent proposes three to six live controls that matter for that
  design, such as section spacing, type scale, accent colour, corner radius, density, image treatment or column count.
  They show in a Tweaks panel and change the canvas instantly, with no model call. "Keep" writes the values into
  the design and the design system's overrides.
- **Variations (row 2892).** "Show 3 directions" makes alternatives that differ in a real way (layout, type
  pairing, colour mood, density), not cosmetically. They sit side by side with a one-line rationale each. The user
  picks one, or selects parts from several ("this header, that grid"), and the agent merges them into the
  current draft.

## Design systems (row 2893)

- **Setup** reads any of: a code repository (CSS variables, Tailwind config, theme files, component library),
  design files, slide decks, logos and palette files. It proposes a system with colour tokens (semantic:
  background, surface, text, muted, accent, danger, plus light and dark), a type scale with font families,
  a spacing scale, radii, shadows, components (buttons, inputs, cards, navigation, tables) and layout
  patterns. Each token shows the source it came from.
- **Review** shows the system as a specimen page. The user edits any token or component, then Publishes. The
  published system is the default for new designs. Several systems can exist (sub-brands), and each design records which one it
  uses.
- **Remix** opens a chat scoped to the system ("make the accent warmer and buttons less rounded") and creates a new
  version. Designs on the old version keep it until the user updates them.

## Inputs (row 2894) and outputs (row 2895)

- **Inputs**: a text prompt, screenshots and images (layout read from the image), DOCX, PPTX or XLSX (content
  and structure), a code folder, and elements captured from a page in the browser pane (picked with the element
  picker, kept as structure plus computed styles, never as copied proprietary assets).
- **Outputs**: interactive prototypes (clickable, with states and transitions), wireframes (greyscale), landing
  pages and microsites, pitch decks (16:9 slides with presenter mode), social assets at platform sizes, and,
  marked experimental, code-powered designs with shaders, 3D, voice or built-in local AI.

## Export and handoff (row 2896)

- **Export**: PDF (one page per frame or slide), PPTX (editable text boxes, not images), PNG at 1x/2x/3x, and
  standalone HTML (one self-contained file, no remote resources).
- **Handoff to Code mode** packages the design source, the system's tokens as CSS variables or a theme file
  matching the target repository, a component inventory, every screen with its states, and a short intent note
  (what matters, what is flexible). It opens a Code-mode task in the chosen workspace, already briefed. The
  coding agent maps tokens onto the repository's existing theme instead of hard-coding values.

## Sharing (row 2897)

A design can be shared as view, comment or edit: as a local file bundle, or as a LAN link served by this Mac
while the app is open. Editors chat with the agent in the same thread, and every revision records its author.

## Quality bar the agent holds (see the `designing-interfaces` skill)

The agent follows the built-in `designing-interfaces` skill: real content, one clear focal point per view,
a consistent spacing and type scale, accessible contrast (WCAG AA) and focus states, light and dark themes,
responsive behaviour at every device size, and restraint (fewer colours, fewer fonts, more whitespace).

## Acceptance

Each row is Have only after a real Electron run that exercises it. For example: a prompt draws a frame; a pinned
comment changes only its element; a direct text edit survives the next agent revision; a slider changes the
canvas with no model call; three variations differ in layout; a design system extracted from a fixture
repository shows its sources; and the exported HTML opens offline. The handoff opens a Code task whose first
message contains the token file and the screen list.

## Implementation status

### `/design <brief>` (row 2888, first slice)

In an open task of the desktop app, `/design a landing page for a small bakery` (a bare `/design` still only opens the canvas):

1. creates the starter prototype `design/prototype-<n>.html` through the artifact service (`createDesignDocument`, the same call as
   **New prototype**) so the canvas follows that file;
2. opens the design canvas as a side-pane tab beside the conversation;
3. sends the agent one message (`buildDesignModeBrief`, `packages/ui/src/design-canvas/designMode.ts`): load the `designing-interfaces`
   skill; if something important is open, ask at most three short questions with options in **one** round with `AskUserQuestion` before
   drawing, and draw immediately when the request is fully specified; then write one complete real-looking draft into that file as one
   self-contained HTML file (no scripts, no remote resources) and change **that same file in place** for every revision, creating no
   second file unless the user asks for a variation.

The canvas checks its file every 3 seconds and captures a new version when it changes, so a revision updates the same frame in place. A CLI
or custom command named `design` keeps that command. A draft with no task, a window without the artifact sandbox, a read-only task window or
a message with attachments refuses with a toast and sends nothing. Picking Design in the composer and the automatic switch for visual requests
are not built yet. Verification: `packages/ui/test/designMode.row2888.test.ts` and `tests/fixtures/design-mode-real-app.row2888.mjs`
(the canvas opens beside the chat with one frame, the model's request carries the brief, the question appears, the written design shows in
the frame, and a revision changes that frame's version while there is still one frame; scripted loopback model).

### Pinned comments (row 2889, first slice)

On each prototype frame of the design canvas, a **Comments** panel pins a note to an element that has an `id`: pick the element from the
list (`#cta <button> Order now`), write the note, **Pin**. A numbered badge appears over that element on the canvas (its position is read from
the guest page and scaled by the board zoom) and the note appears in the list with a status: **Open** (not sent), **Sent** (sent, file
unchanged), **Applied** (the agent resolved it, or the element or the prototype file changed after the send) or **Element gone**.
**Send N to the agent** sends the open notes through the task's review-comments send, naming each element. The pins are the task's element
comments (`specs/element-feedback.md`), so they persist with the task and survive edits to the file. Click-to-pin on the canvas is described under row 2889b below. The **needs you** badge is described under row 2889c. Design mode's brief asks the agent to give each section and key element a
unique `id`. Verification: `packages/ui/test/designPins.row2889.test.ts`, `tests/fixtures/design-pins-real-app.row2889.mjs`.

### Direct edits (row 2890, first slice)

Each prototype frame has an **Edit** toggle. With it on, the host injects a small script into the sandboxed guest (it never loads from the file and
only reports): hovering outlines an element with an `id`, a click selects it, a double-click on a text element edits its text in place (Enter or
leaving the element commits, Escape cancels), and Delete removes the selected element. Each edit is applied to the HTML source by element id
(`editDesignMarkupElement`, `packages/shared/src/design-markup-edit.ts`: only that element changes, an element with children or a script/style cannot
be text-edited, a duplicate or missing id is refused) and written through the workspace's guarded file write (precondition on the file's hash,
one step in the shared undo history); the canvas shows the new file like any revision. No model call is made. Drag and resize are described under row 2890b below.
Verification: `packages/shared/test/design-markup-edit.row2890.test.ts`, `tests/fixtures/design-direct-edit-real-app.row2890.mjs`.

#### Drag to move and resize (row 2890b)

With Edit on, pressing on an element with an `id` selects it and dragging (after a 3 px threshold) moves it live as an inline
`transform: translate(Xpx, Ypx)`; a small handle at the selected element's bottom-right corner resizes it as inline `width` and `height` in px
(minimum 8 px). On mouse-up the guest script reports `{id, type:"style", properties}` on the same `__orvlet_design_edit` console channel. The host
validates the properties again (`sanitizeDesignStyleProperties`: only `transform` as `translate(<px>, <px>)`, `width` and `height` as plain px
values; anything else, such as other properties, `calc()` or a `;`, is refused) and `editDesignMarkupElement` merges them into the element's own `style`
attribute (same-named declarations are replaced, other declarations and the rest of the file are untouched, scripts and the page itself are refused),
saved through the same guarded write and undo step. No model call is made. The handle lives only in the live guest and is never written to the file.
Not built: snapping, multi-select, rotating, and keyboard nudging. Status: PARTIAL pending the real-app run.
Verification: `packages/shared/test/design-markup-edit.row2890.test.ts`, `tests/fixtures/design-drag-edit-real-app.row2890b.mjs`.

#### Replace an image (row 2890i)

With Edit on, double-clicking an `<img>` that has an `id` reports `{id, type:"image"}` on the same `__orvlet_design_edit` channel. The host opens the
platform file chooser (`platform.selectFile`), reads the chosen PNG, JPEG, GIF or WebP through the file service's `readMediaPreview` and applies
`{type:"image-src", src}` where `src` is a `data:image/<png|jpeg|gif|webp>;base64,...` URI. `editDesignMarkupElement` only accepts that shape (any other
scheme, SVG, a non-image type or malformed base64 is refused), only on `img` elements, and refuses a source over 600 KB; only the `src` attribute changes.
Saved through the same guarded write and undo step; no model call. Not built: replacing CSS background images, SVG, or resizing the source. Status: PARTIAL pending the real-app run.
Verification: `packages/shared/test/design-markup-edit.row2890.test.ts`, `tests/fixtures/design-image-edit-real-app.row2890i.mjs`.

### Generated adjustment sliders (row 2891, first slice)

For each draft the agent declares three to six live controls inside the prototype: CSS custom properties in `:root` plus a JSON manifest in
`<script type="application/json" id="orvlet-tweaks">` (a data block that never runs, so the page still has no scripts) or a
`<!-- orvlet-tweaks: [...] -->` comment, for example `{"id":"radius","label":"Corner radius","type":"range","var":"--radius","min":0,"max":32,"unit":"px","default":8}`.
Types are `color`, `range` and `select`; variable names must match `^--[a-z0-9-]+$`; colours are hex; select values must come from the options; a manifest
with fewer than three valid controls shows nothing and more than six are cut. Under the frame a **Tweaks** panel shows one control per entry with its
value; moving one sets the variable on the guest's root element through `webview.executeJavaScript` (only after dom-ready, in try/catch, re-applied when the
guest reloads) with no model call. **Reset** removes the live values. **Keep** reads the file, rewrites the manifest defaults and each variable in the
`:root` block (adding a `:root` style block for a variable the page did not declare) and saves through `writeWorkspaceTextFile` with the read hash, so a
changed file is refused instead of overwritten; the canvas then captures the new version. Design mode's brief asks the agent for these controls. Not built:
writing the chosen values into a design system's own overrides (a design system has no override store; the kept `:root` values follow the linked tokens in
the page and so override them for this prototype only). Verification: `packages/ui/test/designTweaks.row2891.test.ts`,
`packages/ui/test/designMode.row2888.test.ts`, `tests/fixtures/design-tweaks-real-app.row2891.mjs`.

## Create a design system from the codebase (row 2893)

The design-systems bar has **Create from codebase**. It runs in three parts, all offline.

- **Collect.** The workspace's Host (`scanDesignSystemSources`) reads at most 40 candidate files of at most 256 KB each:
  `.css`/`.scss`/`.sass`/`.less`, `tailwind.config.*`, and `theme.json`/`tokens.json`/`design-tokens.json`. It skips
  `node_modules`, `dist`, `build`, hidden folders, symbolic links and the design-system library itself, and keeps a file only
  when its `realpath` is inside the workspace.
- **Extract.** `extractDesignTokens` (`packages/shared/src/design-system-extract.ts`, pure, no evaluation) reads CSS custom
  properties from `:root`, `.dark`, `[data-theme=dark]` and a dark `prefers-color-scheme` block (resolving `var()` chains),
  the `theme`/`theme.extend` object of a Tailwind config with a small tokenizer (nested colours, `fontFamily`, `spacing`,
  `borderRadius`, `boxShadow`, `fontSize`) and JSON token files. Names map to semantic colour roles (`background`,
  `surface`, `text`, `muted`, `accent`, `danger`; dark values get a `-dark` suffix) and to `font-family-*`, `font-size-*`,
  `space-*`, `radius-*` and `shadow-*`. Every token carries `{path, line}`. Unresolved variables, unsafe values and
  unclassified variables are reported as warnings, never thrown.
- **Review and Publish.** A table shows each token, an editable value and its source `path:line`. **Publish**
  (`publishCodebaseDesignSystem`) writes the reviewed tokens as a normal `design-system.json` package (with a `sources` map in
  the manifest, license `LicenseRef-workspace-codebase`), runs the ordinary import and creates a version holding every token.
  Publishing the same system again creates the next version (`1.1.0`).

Not built: components and layout patterns are not inferred; SCSS `$variables` are not read.
Verdict: PARTIAL until the real-app run (`tests/fixtures/design-system-codebase-real-app.row2893.mjs`) is done.

### SCSS, components, design files and Remix (row 2893c)

- **SCSS variables.** `$name: value;` declarations are read like CSS custom properties (nested `$` references
  resolve within the scan; a `$` that cannot be resolved is skipped with a warning). Names containing `dark`
  become dark-mode tokens. Component rules in the same file have their `$variables` replaced by the values, so a
  published component stylesheet is plain CSS.
- **Components and layout patterns.** Top-level CSS/SCSS rules whose selector names a familiar component
  (button, input, card, nav, table, badge, modal, …) or whose element is a form/table/nav element become a
  component stylesheet; a rule that lays out with `display: grid|flex` becomes a `layout-…` pattern. Each rule
  is sanitized (no `url(`, `@import`, `expression(`, script) and capped; the review lists each name, selector
  and source. Publish writes `components/<name>.css` into the package and selects them in the version.
- **Design files, decks, logos and palettes.** The scan reads a bounded set of binary design sources (16 files,
  4 MiB each): PNG (8-bit, non-interlaced; sampled and bucketed to dominant colours), SVG fills/strokes/gradient
  stops, Adobe `.aco` and `.ase` swatches, a `.pptx` theme (`srgbClr` values and `latin` typefaces) and a `.sketch`
  archive (named colour objects and text-style fonts). Every colour or typeface becomes a token whose source is
  the file; values that cannot be read are reported, never thrown. JPEG/WebP/AVIF are listed as sources but their
  pixels are not decoded.
- **Specimen.** The review renders the specimen page with swatches, a type scale, spacing bars and a sample card,
  navigation, button, input and table drawn from the extracted or edited values (unsafe values are not rendered).
- **Default for new designs.** `publishCodebaseDesignSystem` with `default: true` (the review's checked box) stores
  `design/systems/.default.json` in the workspace, and `setDefaultDesignSystem`/`getDefaultDesignSystem` change and
  read it. `createDesignDocument` (project location) and `saveDesignDraft` apply the default system to a new
  prototype before it is returned, so "New prototype", "New output" and a saved draft carry the system without
  pressing Apply; the page records `design-systems/<id>@<version>` in its Orvlet block.
- **Remix in chat.** The design-systems bar has **Remix in chat**. One message to the task names the system, its
  version and every token, and asks for exactly one fenced JSON object `{"changes":{…},"summary":"…"}`. The reply is
  parsed (unsafe names and values are dropped), the working-copy manifest is patched, and
  `remixDesignSystemVersion` creates the next immutable version (`1.0.0`, `1.1.0`, …). Designs on the old version
  keep it. Several systems coexist as independent folders with their own versions; the bar lists them all and marks
  the default.
Verdict: PARTIAL until the real-app run (`tests/fixtures/design-system-files-real-app.row2893b.mjs`) is done.
Verification: `packages/shared/test/design-system-extract-sources.row2893.test.ts`,
`packages/services/test/designShareSystem.row2893-2897.test.ts`, `packages/ui/test/designRemix.row2893.test.ts`.

### Side-by-side variations (row 2892, first slice)

Each prototype frame has a **Show 3 directions** button. It sends the task's agent (a real steer message, not a composer draft) a brief that asks for exactly
three alternative files next to the prototype, `design/<name>.variant-a.html`, `.variant-b.html` and `.variant-c.html`, that differ in a real way (layout, type
pairing, colour mood, density) rather than cosmetically, each starting with `<!-- orvlet-variant: {"label":"A","rationale":"one line"} -->`. The canvas
groups every `*.variant-<letter>.html` file under its base prototype (when the base exists) as a **Variations** row: the variants sit side by side at the same
device size, each captioned with its label and rationale parsed from that comment (`parseDesignVariant`, `packages/ui/src/design-canvas/designVariants.ts`; a
missing or malformed comment shows the file name and no rationale). **Use this direction** copies the variant's source over the base prototype through the
workspace's guarded file write (precondition on the base file's hash, so a base that changed meanwhile is refused), and the base frame updates like any revision;
the variants stay. **Merge into draft** takes a free-text part ("the header", "the pricing grid") and sends the agent a message naming the variant file and
asking it to bring that part into the current draft in place. Not built: picking parts by clicking elements inside a variant, and removing a variant row (see rows 2892c and 2892e).
Verification: `packages/ui/test/designVariants.row2892.test.ts`, `tests/fixtures/design-variations-real-app.row2892.mjs`.

#### Use this part (row 2892c)

Each variant frame has an **Element id** select (the ids found in that variant's source, page-level, script and style elements excluded) and a **Use this part**
button. It replaces the base prototype's element with the same id by the variant's element outerHTML (`replaceDesignMarkupElement`,
`packages/shared/src/design-markup-edit.ts`), through the guarded write with a hash precondition on the base; the rest of the base is unchanged. It is refused
when the id is missing or duplicated in either file, or when the part contains a script, frame, object or embed. Unmet: the workspace file service has no
delete operation, so **Remove variant** is not built (removing a variant file needs a guarded delete first); picking a part by clicking inside the variant frame
is not built either. Verdict: PARTIAL until the real-app run (`tests/fixtures/design-variations-parts-real-app.row2892c.mjs`).
Verification: `packages/shared/test/design-markup-edit.row2892c.test.ts`.

#### Pick part by clicking (row 2892d)

Each variant frame has a **Pick part** toggle (pressed while on, labelled Picking). While on, the host injects a guest script after dom-ready (inside try/catch,
removed when toggled off) that outlines the element with an id under the pointer and, on click, swallows the click and reports only that id through the
webview console-message channel (`packages/ui/src/design-canvas/designVariantPick.ts`, the same pattern as Comment mode). The host sets the frame's
**Element id** select to it; **Use this part** is unchanged and still validates the id against both files. Elements without an id are not pickable; the guest
never writes anywhere. Verdict: PARTIAL until the real-app run (`tests/fixtures/design-variations-pick-real-app.row2892d.mjs`).
Verification: `packages/ui/test/designVariantPick.row2892d.test.ts`.

#### Remove variant (row 2892e)

Each variant frame has a **Remove variant** button. After a confirm it reads the variant (for its hash) and calls the file service's new
`deleteWorkspaceFile({ workspaceRoot, path, expectedSha256 })` (`packages/services/src/file/workspaceTextFileEdit.ts`, contract in
`packages/shared/src/workspaceTextFileEdit.ts`, see `specs/file-editor.md`, "Guarded delete"). The caller only offers it for
`design/<name>.variant-<letter>.html` (`isRemovableVariantPath`). The service refuses paths outside the workspace root, `.git`, symlinks and
non-regular files, conflicts when the hash no longer matches, serializes with saves of the same path, and unlinks the file (no OS-trash helper exists in the
services layer, so the delete is permanent; the confirm says so). The frame disappears through the normal file watch; the base prototype is untouched.
The file service is called in-process by the Host, so there is no separate IPC schema; read-only task windows do not allow the method (not on the lease's read list).
Verdict: PARTIAL until the real-app run (`tests/fixtures/design-variations-remove-real-app.row2892e.mjs`).
Verification: `packages/services/test/workspaceTextFileEdit.test.ts` (guarded delete).

## Export and handoff status (row 2896)

Built: **Export HTML** on each prototype frame (`toStandaloneHtml` verifies no remote src/href/url()/@import, no
`<script src>`, no external stylesheet; anchors are allowed; a failing page is reported, not altered, and not saved) saved
through the guarded save dialog; **Hand off to Code** in the canvas toolbar (`buildDesignHandoff`: screens with their
element inventory, the design-system tokens read from the page's embedded Orvlet block as a CSS-variables block, the
design source capped at 24,000 characters, an intent note, and the instruction to map tokens onto the repository's
theme). The review dialog shows the exact message; nothing is created until Create task, which uses `createSession`.
Not built: PPTX is built in row 2896c below. The handoff targets the canvas's own workspace (no workspace chooser).

## Sharing status (row 2897, first slice)

Superseded by "LAN link, identities and the folder bundle (row 2897c)" below for the current behavior; this
paragraph keeps the first slice's history.

Built: a **Share** control on each prototype frame with an access level of view, comment or edit, a name for the revision log, and **Write bundle**.
The bundle is written next to the design through the workspace's guarded file operations (`createDesignShareBundle`,
`packages/ui/src/design-canvas/designShare.ts`): `design/.share-<name>.html` (the design, only if `toStandaloneHtml` finds nothing remote), `design/.share-<name>.json`
(access level, author, created time, the design name and the revision log) and `design/.share-log.json`. The guarded writer cannot create folders or files from
raw content, so the bundle is three hidden sibling files (a new file is seeded by a guarded copy, then written with the hash precondition) rather than a folder, and the
canvas does not list them. Sharing again keeps the creation time and revision log. When a design that has a share bundle is changed through the app (direct edit, Tweaks
**Keep**, **Use this direction**), the author recorded in its share.json is appended to `.share-log.json` (best effort, capped at 200 entries). Access levels in a file
bundle are advisory metadata: the panel and share.json say so, and nothing authenticates or enforces them.
Not built: the LAN link. The repo has host HTTP servers for other features (project share, collab), but none is a safe, reusable facility for serving a design, so no
listener is opened. Also not built: a bundle folder and per-person identities. Agent revisions and importing are built in the next section.
Verification: `packages/ui/test/designShare.row2897.test.ts`, `tests/fixtures/design-share-real-app.row2897.mjs`. Verdict: PARTIAL until the real-app run.

### LAN link, identities and the folder bundle (row 2897c)

The **Share** panel now offers both shapes:

- **Folder bundle.** `writeDesignShareBundle` (Host) writes `design/share/<design-name>/` with `index.html` (the
  checked standalone page), `share.json` (access, author, people, creation time and every revision), `revisions.json`
  and `README.txt`. Re-sharing keeps the creation time and appends a revision; the folder is a real folder, not three
  hidden sibling files, and the panel shows its path.
- **LAN link.** **Start LAN link** opens one HTTP listener in the Host that owns the workspace, bound to this Mac's LAN
  IPv4 address (loopback with a note when there is none) on a random port, while the app is open. Every name added to
  the panel gets its own 128-bit token link and an access identity: **view** (read the page and the design),
  **comment** (also comment and chat with the agent) or **edit** (also save the design source). The server enforces
  the identity on every route, refuses an unknown token, rate-limits per source, caps bodies, serves only that one
  design and sends no-store/`nosniff`/no-referrer headers. A save is a hash-preconditioned write of the same project
  file (a stale save is refused), so the canvas picks the new revision up like any other edit. File-bundle access
  metadata remains advisory and the panel says so; the LAN link is the enforced shape.
- **One thread.** A commenter's or editor's chat message is forwarded by the owner's app to the same task's agent
  (`sendPrompt` on the task, not a new conversation); the agent's reply is posted back into the shared thread, so the
  editor sees it on the page and the owner sees both in the task. Comments and the agent reply appear in the panel's
  **Shared thread**; the owner can also write there.
- **Stop** closes the listener; links stop answering.

Verdict: PARTIAL until the real-app run (`tests/fixtures/design-share-lan-real-app.row2897.mjs`) is done.
Verification: `packages/services/test/designShareSystem.row2893-2897.test.ts` (listener, identities, stale save,
folder bundle), `packages/ui/test/designShare.row2897.test.ts`.
### Agent revisions and Import bundle (row 2897b)

Built: each prototype frame compares the design file's hash (from the guarded read) with the hash it last saw. A change that is not the last hash the app itself wrote
(direct edit, Tweaks **Keep**, **Use this direction**, **Use this part**, tracked by `recordSharedDesignRevision`) is appended to `design/.share-log.json` as a revision with author
`agent` and kind `agent-edit`, only for a design that has a share bundle; the first look only sets the baseline, and the log stays capped at 200 entries
(`recordAgentRevisionIfChanged`). **Import bundle** in the canvas toolbar picks a share bundle's `.html` through `platform.selectFiles`, checks it with `toStandaloneHtml`, creates a new prototype
(`createDesignDocument`) and fills it with a guarded write (`importDesignBundle`); the toast notes that access metadata is advisory.
Limits: the bundle must be inside the project (there is no safe renderer read of outside files), and the hash tracker lives in memory, so an agent edit made while the canvas was closed is not logged.
The LAN link is still not built (no listener is opened). Verification: `packages/ui/test/designShare.row2897.test.ts`, `tests/fixtures/design-share-agent-real-app.row2897b.mjs`. Verdict: PARTIAL until the real-app run.

## Design inputs (row 2894, first slice)

The canvas toolbar has **Add input**. It opens a small panel: **Choose files** uses the platform file dialog (`selectFiles`), accepts images
(png, jpg, gif, webp, bmp) and DOCX/PPTX/XLSX files and skips anything else with a notice; optional notes; **Send to agent** sends the task's
agent one steer message (`buildDesignInputRequest`, `packages/ui/src/design-canvas/designInputRequest.ts`). Files inside the workspace are named by
relative path, others by absolute path. Images are opened by the agent with its image-read tool. Documents are read by the agent with its Read
tool, which already extracts headings, tables, sheets and slides as text with the shared Office parser; the request tells it to work from at
most 12,000 characters and to summarise the structure first (the renderer does no Office parsing). When exactly one prototype is on the
canvas the request targets it in place, otherwise it asks for a new file under `design/`.
Not built: host-side capped extraction shown in the panel (the cap is an instruction to the agent).
Verdict: PARTIAL until the real-app run (`tests/fixtures/design-inputs-real-app.row2894.mjs`) is done.
Verification: `packages/ui/test/designInputs.row2894.test.ts`.

### Drop and browser capture (row 2894b)

- **Drop**: dropping image/DOCX/PPTX/XLSX files anywhere on the design canvas opens the Add input panel and adds them. Paths come from
  `platform.getPathForFile` (the pattern used by the plugin and MCP dialogs); unsupported types are skipped with a notice, and a drop whose paths
  cannot be resolved says so.
- **Capture from browser pane**: the panel button arms a one-shot capture. The design canvas cannot run `useWebElementPicker` itself because the
  picker needs the Browser pane's `<webview>` (`executeJs`), which only that pane owns. So the user starts **Pick element** in the Browser pane as
  usual; while armed, the panel listens for the picker's existing `orvlet:web-element-context-add-to-chat` window event, takes the element
  (tag, selector, role, text, HTML excerpt, computed styles), marks the event handled, and attaches it as a text-only input
  (`toDesignCaptureInput`): at most 6,000 characters per capture, no assets or remote URLs copied, and the request labels it untrusted page text.
  Caveat: the chat composer may also receive the same event if it listens independently.
Verdict: PARTIAL until the real-app run (`tests/fixtures/design-inputs-drop-real-app.row2894b.mjs`) is done.
Verification: `packages/ui/test/designInputs.row2894b.test.ts`.

## PNG and PDF export (row 2896b, first slice)

Each prototype frame has **Export PNG** with a 1x/2x/3x selector and **Export PDF** next to Export HTML
(`packages/ui/src/design-canvas/DesignExportImage.tsx`). They use the frame's own sandboxed `<webview>`: `capturePage()` for the PNG and `printToPDF()`
for a single page the size of the device frame. PNG at 2x/3x is the captured frame resampled to the larger size (not re-rendered at a higher pixel ratio). The bytes are
checked (`checkDesignExportBytes`, `packages/shared/src/design-export-image.ts`: PNG magic or `%PDF-` header, at most 2 MB) and saved through the existing guarded
save dialog (`saveFileGuarded`), which refuses to write if the design changed meanwhile. No new IPC, no network.
Not built: PPTX (the repo only reads .pptx, there is no writer), multi-page or full-height PDFs, and PNGs above the 2 MB guarded-save limit are refused with a message.
Verification: `packages/ui/test/designExportImage.row2896b.test.ts`, `tests/fixtures/design-export-image-real-app.row2896b.mjs`. Verdict: PARTIAL until the real-app run.
## Design outputs (row 2895, first slice)

The canvas toolbar has a **New output** menu. Each choice creates a starter file through the existing `createDesignDocument` path (no new service
kinds: wireframes, landing pages and social assets are prototype files, a pitch deck is a slide deck) and sends the task's agent one steer message with
the kind's quality bar (`buildDesignOutputRequest`, `packages/ui/src/design-canvas/designOutputs.ts`):
- **Wireframe**: greyscale only (no hue), boxes and labelled placeholders, real hierarchy and annotations, no imagery or brand colour.
- **Landing page / microsite**: one scrolling page with hero, proof, features, call to action and footer, responsive at phone and desktop widths.
- **Social asset**: sized exactly to a platform preset (1080x1080, 1200x630, 1080x1920) with one focal point, large legible type and safe margins.
- **Pitch deck**: a `.slides.md` deck of 16:9 slides, one idea per slide, shown with the existing Present (presenter) mode.
The agent is told to put `<meta name="orvlet-output" content="social-1200x630">` (or `wireframe`, `landing`) in the head. The canvas reads that meta
(`outputFromSource`) and shows a social asset's frame at its real pixel size instead of the device preset; for a file created in this session the
size applies immediately. Without the meta the frame uses the device preset.
Experimental, not built: code-powered designs, shaders, 3D, voice, and built-in local AI. No menu entry exists for them.
Verdict: PARTIAL until the real-app run (`tests/fixtures/design-outputs-real-app.row2895.mjs`) is done.
Verification: `packages/ui/test/designOutputs.row2895.test.ts`.

### Experimental code-powered outputs (row 2895b)

The New output menu also offers four kinds marked experimental; each is an ordinary prototype file whose
`orvlet-output` meta is `experimental-shader`, `experimental-three`, `experimental-voice` or
`experimental-local-ai`. The create path writes a complete, self-contained starter and then sends the agent the
kind's quality bar, which tells it to keep the working code and refine the design around it. Inline scripts are
allowed for these kinds only; the starter has no `src=`, `fetch`, remote URL, `eval` or microphone access.

- **Shader**: a full-bleed WebGL fragment shader (pointer bends it, `prefers-reduced-motion` pauses it) with a CSS
  gradient fallback when WebGL is unavailable;
- **3D**: a depth-sorted, lit, turning solid projected in code, draggable, with no model files;
- **Voice**: the Mac's built-in `speechSynthesis` voices read a short script with Play/Pause/Stop and a transcript;
  it never records or requests the microphone and says so on the page;
- **Local AI**: a character bigram learned at load from a corpus embedded in the page; generation is table lookups
  with no network, worker or service.

The wireframe, landing page, social asset and pitch deck remain prototypes/slide decks, framed as before; the
fixture creates all eight kinds in the app and executes the four starters inside the sandboxed frame.
Verdict: PARTIAL until the real-app run (`tests/fixtures/design-outputs-beyond-screens-real-app.row2895.mjs`) is done.
Verification: `packages/ui/test/designOutputs.row2895b.test.ts`.

### Pinned comments, gap closing (row 2889b)

- **Click to pin (PARTIAL, pending the app run).** Each prototype frame has a **Comment** toggle next to **Edit**. While it is on, the host injects a
  report-only script into the sandboxed guest (same pattern as direct edit, a separate global and console prefix): hovering outlines an element that has an
  `id`, and a click is swallowed in the guest and reported as that id. A small **Pin a comment** dialog then opens for `#id <tag>`; **Pin** creates the
  same element comment as the Comments panel (`useDesignPins.add`), so the badge, numbering, status and Send flow are unchanged. Turning the toggle off
  removes the guest listeners. The C key shortcut is not built.
- **Needs you (superseded by 2889c below).** The stored review comment has only `status` (open or resolved), `sentAt` and `deliveredTo`; the agent's reply is a chat message with no
  link to the comment, so there is nothing to derive the status from without guessing from chat text. The status is not shown. It needs a reply field on the
  comment (agent-written) before it can be built.

Verification: `packages/ui/test/designPins.row2889.test.ts`, `tests/fixtures/design-pins-click-real-app.row2889b.mjs` (written, not run).

### Specimen and default system (row 2893b)

The review above the token table now renders a specimen from the extracted, possibly edited values (`DesignSystemSpecimen.tsx`): colour
swatches, a type scale sample in the extracted font family, spacing bars, and one sample card with a button using the accent, background, text, radius
and shadow tokens. Values that fail `isSafeTokenValue` are not rendered. The review has a **Default for new designs** checkbox (on by default), and the
design-systems bar has **Set as default**. The default is remembered per workspace identity in the viewer's browser storage (the design-systems store has no
default setting) and preselects that system in the bar when the canvas opens.
Superseded by the host-side default below: the default is now stored in the workspace's library and applied to a new
prototype (and to a saved draft) without pressing **Apply to prototypes**; see "SCSS, components, design files and
Remix (row 2893c)".
Verdict: PARTIAL pending the app run of `tests/fixtures/design-system-specimen-real-app.row2893b.mjs`.

## PPTX export (row 2896c)

Each slide deck frame has **Export PPTX** next to Present (`packages/ui/src/design-canvas/DesignSlideDeck.tsx`). The writer
(`packages/shared/src/design-export-pptx.ts`) turns each slide's Markdown into a title (first heading, else first line) and body paragraphs
(bullets keep a "•" prefix, fenced code lines are kept) and emits a minimal valid PresentationML package (one master, one layout, one theme, 16:9)
with one title text box and one body text box per slide holding real text, never images. The ZIP is packed by a small store-only writer in the same
file (no new dependency; yazl exists only in desktop/server). Bytes go through the guarded save dialog and are refused if the deck file changed
during the export.
Not built: Markdown images, tables, nested list levels, speaker notes, fonts or colours from the design system, and deck themes; the output is plain
text boxes on a blank layout. Not verified in PowerPoint or Keynote, only re-read by the repo's pptx reader.
Verification: `packages/ui/test/designExportPptx.row2896c.test.ts`, `tests/fixtures/design-export-pptx-real-app.row2896c.mjs` (not run). Verdict: PARTIAL until the real-app run.

## Design entry in the composer (row 2888b)

An open task of a desktop that can render the design canvas shows a **Design** button (palette icon, label hidden when the composer is compact)
among the composer's leading actions (`packages/ui/src/v4/composer/V4ComposerDesignEntry.tsx`). Pressing it replaces nothing the user typed: it
seeds `/design ` (or prefixes `/design ` to text already in the composer) and focuses the editor; it sends nothing, so the user finishes the brief
and sends as usual and the existing `/design <brief>` flow runs. Hidden without the artifact sandbox or in a remote task. In a draft
without a task the button is shown **disabled** with its reason ("Design starts in a task. Send a first message, then use Design or
/design."), so a new user can find it: `/design <brief>` still needs an open task (the send refuses in a draft), so the draft button seeds
nothing.
Not built: the quiet hint "Describing a change? It edits the open design." under the composer. The composer has no cheap signal for whether a
design canvas tab is open (side-pane tab state belongs to the app shell and is not exposed to the composer), and adding one would need new
cross-component plumbing. Automatic switching for visual requests is also still not built.
Verification: `tests/fixtures/design-entry-real-app.row2888b.mjs` (not run). Verdict: PARTIAL (entry only; hint unmet) until the real-app run.

### Pinned comments, needs you (row 2889c)

A stored review comment may carry `agentReply: { text, askedQuestion, at? }`, written only by the agent of the chat the comment was delivered to,
through the `ReviewCommentResolve` tool's optional `replies` (a reply never resolves its comment; `ids` may then be empty). The Host refuses a reply
for a comment delivered to another chat. A new send clears the reply. A pin shows a **Needs you** badge (reply text as its tooltip) while its comment is
open and `agentReply.askedQuestion` is true. The field is optional, so older comment files read unchanged. Verification:
`packages/services/test/reviewCommentResolve.test.ts`, `packages/ui/test/designPins.row2889.test.ts`,
`tests/fixtures/design-pins-needs-you-real-app.row2889c.mjs` (written, not run). Verdict: PARTIAL pending the app run. Not built: answering from the
badge (the user replies in the chat as before).

### Pinned comments, refresh without focus (row 2889d)

`useReviewComments` takes an optional `poll` option (`{ ms, when }`); other callers are unchanged. The design pins pass `{ ms: 4000, when: designPinsAwaitAgent }`: the
comments are re-read from the Host store every 4 s, quietly (no loading state), only while the page is visible and at least one comment is sent and not resolved.
This is a local Host read, not a network retry. Window focus still refreshes as before. Verification: `packages/ui/test/designPins.row2889.test.ts`,
`tests/fixtures/design-pins-poll-real-app.row2889d.mjs` (written, not run; passes by polling alone). Verdict: PARTIAL pending the app run.

### ID-less byte-exact HTML source write-back (row 3319)

Direct edits on prototypes (`packages/ui/src/design-canvas/DesignDirectEdit.tsx`) are no longer restricted to elements
carrying an explicit `id` attribute.

- **Zero-dependency structural-path patcher (`packages/ui/src/design-canvas/htmlSourceEdit.ts`):** A self-contained
  HTML tokenizer and tree builder locates any element by structural path (`steps: [{ tag, index, siblings }]` from
  `<html>`, plus optional `id` and `className` verification) while respecting `<script>`, `<style>`, HTML comments,
  void elements (`area`, `base`, `br`, `col`, `embed`, `hr`, `img`, `input`, `link`, `meta`, `param`, `source`,
  `track`, `wbr`), foreign SVG self-closing tags, and quoted attributes. It returns exact UTF-16 source ranges
  `[start, end)` so every unrelated byte of the file stays verbatim.
- **Supported byte-exact edits:**
  - Inline `style` property patches that preserve existing declarations and CSS comments, deduplicate repeated
    declarations, and refuse (or flag in preserve mode) `!important` cascade conflicts on the target property or
    related shorthand/longhand properties.
  - Element inner text updates with HTML-entity escaping (`&`, `<`, `>`), refusing mixed child elements, comments,
    void/unclosed tags, and raw-text elements (`script`, `style`, `textarea`, `title`, `noscript`, `template`).
  - Element deletion and validated `img` `src` data-URI replacement.
  - Unambiguous top-level `:root` / `html` CSS custom-property (`--var`) value edits inside `<style>` blocks,
    refusing missing, conditional (`@media` / `@supports`), or multi-declaration variables.
- **Optimistic concurrency guard:** Every edit accepts `expectedSha256` (verified synchronously against the UTF-8
  SHA-256 of the source before mutating) so stale edits fail with `sha256_mismatch` instead of clobbering concurrent
  disk edits.
- **Integration in `DesignDirectEdit.tsx`:** The guest direct-edit script reports both `id` (when present) and the
  element's structural `sourcePath`. Edits to elements with an `id` continue using `editDesignMarkupElement`; ID-less
  elements fall back to `applyHtmlSourceEdit` with the file's read `sha256` precondition and write through the
  existing guarded `writeWorkspaceTextFile` path for project files. For private drafts the artifact service
  uses the same digest check inside the owning task's draft folder (see `specs/design-canvas.md`).
- **Verification:** `packages/ui/test/htmlSourceEditAndLiveReload.row3319.test.tsx` (CPU-only unit tests; real
  Electron run not executed in GPU-off environments).
