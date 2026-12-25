# Cross-editor compatibility: translation, not runtime

## Goal

A user who already has a color theme or another declarative add-on from VS Code, Cursor, a JetBrains
IDE, Nova or another editor can bring the parts Orvlet can honestly use into Orvlet formats, and gets
a plain report for the rest. Translation never runs another editor's code: foreign executable code
found while importing is refused, not emulated and not silently sandboxed into an Orvlet extension
(`specs/extensions.md` extensions are code the user wrote or chose in Orvlet's own format). The one
place third-party VS Code extension code runs is the separate, explicitly installed and enabled
OS-sandboxed command runner of `specs/cross-editor-executable-translation.md` ("Class 2"), which
models a small, named API subset and never claims VS Code compatibility.

"Plugin" in this document covers every add-on kind: extensions, themes, snippets, keybindings,
commands, language packs, MCP/app integrations and marketplace listings.

## Vocabulary (one status per piece, used by code, interface and reports)

| Status | Meaning |
| --- | --- |
| `usable-now` | Already works through an existing Orvlet owner without translation (for example an MCP server listing from the MCP Registry becomes a draft in the MCP form, `specs/plugin-sources.md`). |
| `translatable` | Declarative data a shipped translator converts into a usable Orvlet artifact (a VS Code/Cursor color theme becomes a user color theme; a VS Code snippet file becomes Orvlet clips; a VS Code keybinding for a command with an Orvlet equivalent becomes a shortcut binding, below). |
| `metadata-only` | Orvlet can list and describe it (name, publisher, license, declared commands) but no Orvlet owner gives it behavior, or a condition Orvlet cannot evaluate (a keybinding `when` clause) keeps it from being applied. |
| `unsupported` | No honest equivalent exists, or using it would mean running foreign code (a VS Code extension's `main`, a JetBrains plugin jar, a Nova extension's JavaScript). It is refused with a reason. |

Every report entry carries a human-readable `detail` naming what happens instead ("listed only; no
keybinding is changed"). A piece is never dropped silently: unmapped, invalid and refused pieces are
all listed.

## Owners (existing; this slice adds no second owner)

| Concern | Owner |
| --- | --- |
| Orvlet color theme format, validation, contrast | `@orvlet/shared/color-themes` (`UserColorTheme`, `parseUserThemeFile`, `isThemeColorValue`); preview and Apply in Settings → Appearance (`specs/themes.md`) |
| Cross-editor translation and inspection (pure, no I/O) | `@orvlet/shared/cross-editor-translation` (`translateVsCodeThemeFile`, `translateJetBrainsThemeFile`, `translateJetBrainsUiThemeFile`, `translateNovaThemeFile`), `@orvlet/shared/cross-editor-manifest` (`inspectVsCodeExtensionManifest`, `inspectJetBrainsPluginXml`, `inspectNovaExtensionManifest`) `@orvlet/shared/cross-editor-addons` (`translateVsCodeSnippetsFile`), `@orvlet/shared/cross-editor-keybindings` (`translateVsCodeKeybindingsFile`) and `@orvlet/shared/cross-editor-catalog` (`listBundledStarterCatalog`) |
| Snippets | Clips (`specs/terminal-workbench.md`, "Clips"): `@orvlet/shared` contextual clips (`ContextualClipInput`, `${1:name}` placeholders) stored by `ContextualClipsService`. Inserting a clip never runs it. |
| Keyboard shortcuts | `@orvlet/shared/shortcutCommands` (`SHORTCUT_COMMANDS`, `parseShortcutBinding`, `serializeShortcutBinding`); user overrides keep their existing settings owner. |
| Plugin-shipped themes | `readPluginThemes` (Orvlet theme format only; unchanged by this slice) |
| Installed syntax grammars and file icon themes | The editor add-on store on the Local Host (`createEditorAddonStore`, `packages/services/src/editor-addons/editorAddonStore.ts`), exposed as optional `IPluginManagementService` methods; record shapes and validation in `@orvlet/shared/editor-addons`. The file editor (`specs/file-editor.md`, "Installed TextMate grammars") and the file tree read from it; nothing else writes it. |
| Editor syntax colors | The optional `syntax-*` color theme tokens (`specs/themes.md`, "Syntax colors"); imports fill them like any token. |
| Catalog content (what the Plugins page lists) | Bundled plugin definitions + user-added sources (`specs/plugin-sources.md`). Suggested sources are static bundle data. Nothing else may populate a listing. |
| Executable add-ons | Orvlet extensions and plugins under their own approval rules (`specs/extensions.md`, `specs/extension-allowlist.md`). Foreign `main` code never enters these. |
| MCP servers from other ecosystems | The MCP Registry draft mapping and `.mcpb` review (`specs/plugin-sources.md`, `specs/mcp-bundles.md`) — already `usable-now`. |

## This slice: VS Code / Cursor color themes

Cursor is a VS Code fork and uses the same theme JSON (`colors`, `tokenColors`,
`semanticTokenColors`, `type`), so one translator serves both.

- **Entry point.** Settings → Appearance → Color theme gains **Import VS Code / Cursor theme…** next
  to **Load theme file…**. The user picks a local theme JSON file (at most 256 KiB, read through the
  Local Host's file service like a theme file). Nothing is fetched; there is no gallery, marketplace
  or CDN lookup, and no file is read until the user picks it.
- **Translation.** `translateVsCodeThemeFile(text, { fileLabel })` parses the file (strict JSON, or
  JSON with `//` / `/* */` comments and trailing commas — stripped by a string-aware scan so a
  comment marker inside a string value is kept), then maps workbench `colors` keys onto Orvlet
  semantic tokens through a fixed table (`editor.background` → `background`,
  `sideBar.background` → `sidebar`, `terminal.ansi*` → `terminal-*`, …). Each Orvlet token takes the
  first present, valid source key in its fallback order. Every mapped value must pass
  `isThemeColorValue`; an invalid value is skipped and reported, never carried into CSS. The result
  is validated with the ordinary user-theme schema (`validateUserColorTheme`), so an import can
  never produce a theme the editor itself would refuse.
- **Appearance.** A VS Code theme declares one appearance (`type: "dark" | "light"`, or the
  extension manifest's `uiTheme`). The translated theme sets only that appearance's tokens; the
  other appearance keeps the built-in values, exactly like a partial user theme file. A theme with
  no usable appearance marker is refused with that reason instead of guessed.
- **Package inheritance.** A caller can supply a package-relative entry path and a local file
  map or synchronous lookup of already-local file contents. Includes resolve relative to the
  declaring file, within that package root. Absolute paths, URLs, root escapes and cycles are
  reported. The chain is capped at eight includes of at most 256 KiB each. Base dictionaries
  merge before child dictionaries. The child replaces matching semantic selectors and supplies
  the TextMate palette slots it defines. An unavailable or refused include leaves loadable colors available for review. A
  standalone import reads only the selected file.
- **Editor syntax.** Common TextMate scopes and standard semantic token kinds fill the thirteen
  `syntax-*` slots. Within a file, broad TextMate scopes represent their palette slot ahead of
  narrower variants. An unqualified semantic selector takes precedence over its modifiers or
  language variants. Semantic colors override TextMate
  syntax colors when enabled. A scope-less TextMate rule can fill missing editor foreground and
  background. Unmapped scopes, modifier and language distinctions, syntax styles, and rule
  backgrounds are reported. Invalid and diff markup scopes do not set UI status colors.
- **Terminal and control contrast.** All sixteen ANSI colors and the inactive terminal selection
  map to terminal tokens. The report flags an input border below 3:1 against either the input
  fill or its surrounding canvas, including when an omitted border uses the appearance fallback.
- **What is not translated (reported, never approximated).** `colors` keys with no Orvlet token
  are listed (capped) as ignored. The theme name is trimmed to the schema's 60 characters when
  longer, and the report says so.
- **Review before use.** The translation fills the existing custom-theme editor and live preview and
  shows the report inline (mapped count, provenance, ignored and unsupported pieces). The app
  changes only when the user presses **Apply theme**, like any loaded theme file. Contrast warnings
  cover Light, Dim and Dark, including synthesized Dim. The review shows the draft’s own
  workspace miniature and ANSI colors, independent of the current slot, seasonal rule and
  saved appearance. Translation failures keep the report, including when zero colors map.
- **Provenance and license.** The report preserves the source theme's name and, when the caller
  supplies them, the publisher/author and license of the file or extension it came from. A missing
  license is shown as "License not stated in the source" — never invented. Importing a file the user
  already has on this computer for their own use is allowed regardless; Orvlet does not redistribute
  it, upload it, or claim the original author endorses Orvlet.

## This slice: JetBrains `.icls` color schemes

A JetBrains editor color scheme is an XML file (`.icls`, exported from Settings → Editor → Color
Scheme) with one `<scheme name="…" version="142" parent_scheme="…">` root, a `<colors>` block of
`<option name="CARET_COLOR" value="a9b7c6"/>` editor-chrome colors and an `<attributes>` block of
`<option name="TEXT"><value><option name="FOREGROUND" …/><option name="BACKGROUND" …/></value></option>`
text attributes. Values are bare hex without `#`. An `.icls` file carries editor colors only;
JetBrains window/UI themes are the `.theme.json` format in the next slice.

- **Entry point.** Settings → Appearance → Color theme gains **Import JetBrains (.icls)…** next to
  the VS Code import. The user picks a local file (at most 1 MiB; exported schemes are larger than
  VS Code theme JSON), read through the Local Host's file service. Nothing is fetched.
- **Parsing (data only).** `translateJetBrainsThemeFile(text, { fileLabel, publisher?, license? })`
  scans the XML with a small purpose-built reader: no DOM, no external entities, no DTD. A file
  containing `<!DOCTYPE`/`<!ENTITY`, no `<scheme>` root, or no `<colors>`/`<attributes>` content is
  refused with that reason. Only the five predefined XML entities and numeric character references
  are decoded in attribute values. Nothing in the file is executed, resolved or fetched;
  `parent_scheme` inheritance is never followed (see below).
- **Appearance.** Derived from `parent_scheme` only: a name containing `Darcula` or `Dark` is dark;
  `Default` or a name containing `Light` is light (all case-insensitive). Any other or missing parent
  is refused instead of guessed, exactly like an undeclared VS Code `type`. The translated theme
  sets only that appearance's tokens.
- **Translation.** `<colors>` options and `<attributes>` foreground/background/effect colors are
  flattened to source keys (`colors:SELECTION_BACKGROUND`, `attributes:TEXT.BACKGROUND`, …), `#` is
  restored, and each value must pass `isThemeColorValue` (6- or 8-digit bare hex is the only form a
  scheme writes; anything else is skipped and reported as invalid). A fixed fallback table maps
  them onto Orvlet tokens: `TEXT.BACKGROUND` → `background`, `TEXT.FOREGROUND` → `foreground`,
  `DEFAULT_COMMENT.FOREGROUND` → `foreground-subtle`, `LINE_NUMBERS_COLOR` → `foreground-subtlest`,
  `SELECTION_BACKGROUND` → `selected`/`terminal-selection`, `GUTTER_BACKGROUND` →
  `sidebar`/`background-alt`, `INDENT_GUIDE`/`RIGHT_MARGIN_COLOR` → `border`,
  `HYPERLINK_ATTRIBUTES.FOREGROUND` → `brand`, `ERRORS_ATTRIBUTES`/`CONSOLE_ERROR_OUTPUT` →
  `destructive`, `WARNING_ATTRIBUTES` → `warning`, `DIFF_INSERTED`/`DIFF_DELETED` backgrounds →
  `diff-added`/`diff-removed`, `SEARCH_RESULT_ATTRIBUTES` background → `find-highlight`,
  `CONSOLE_BACKGROUND_KEY` → `terminal-bg`, `CONSOLE_NORMAL_OUTPUT.FOREGROUND` → `terminal-fg`,
  `CARET_COLOR` → `terminal-cursor`, and the `CONSOLE_*_OUTPUT` foregrounds → the 16 `terminal-*`
  ANSI tokens. The result is validated with `validateUserColorTheme`.
- **What is not translated (reported, never approximated).** Every other text attribute
  (`DEFAULT_KEYWORD`, language-specific scopes such as `JAVA_KEYWORD`, …) is a per-scope syntax
  color with no Orvlet token equivalent: counted and listed as `unsupported`, like `tokenColors`.
  `FONT_TYPE`/`EFFECT_TYPE` (bold, italic, underline style) are reported the same way.
  `baseAttributes` and `parent_scheme` inheritance are not resolved — only colors written in this
  file are translated, and the report says so when either is present. Unmapped `<colors>` options
  are listed (capped) as ignored. Scheme metadata beyond the name (`<metaInfo>`, properties) is
  not carried over.
- **Review before use and provenance.** Same editor, preview, contrast check and **Apply theme**
  flow as every import; nothing applies before **Apply theme**. The report preserves the scheme
  `name` and, when the caller supplies them, the publisher and license of the plugin the scheme
  came from; an `.icls` file itself states neither, so a bare file reads "License not stated in
  the source" — never invented. The theme name is the scheme name, shortened to 60 characters
  with a note when longer.

## This slice: JetBrains `.theme.json` UI themes

A JetBrains UI theme is a JSON file (`*.theme.json` inside a theme plugin) with `name`, a `dark`
boolean, an optional `editorScheme` path (the companion `.icls`, imported separately above), a
top-level `colors` palette (`{ "Blue": "#…" }`) and a `ui` object whose component keys are either
flat (`"Panel.background": "#…"`) or nested (`"Panel": { "background": "…" }`, deeper for
gradients: `"Button": { "default": { "startBackground": "…" } }`). A `ui` value is a hex color or
the name of a palette entry.

- **Entry point.** Settings → Appearance → Color theme gains **Import JetBrains UI theme
  (.theme.json)…** next to the `.icls` import. The user picks a local file (at most 256 KiB), read
  through the Local Host's file service. Nothing is fetched; `editorScheme` is never followed.
- **Translation.** `translateJetBrainsUiThemeFile(text, { fileLabel, publisher?, license? })`
  parses the file as data (the shared JSON-with-comments reader), flattens `ui` to dotted keys,
  resolves a value that names a `colors` palette entry one level (in-file data only; an
  unresolved name is an invalid color, never guessed), and maps through a fixed fallback table:
  `Panel.background` → `background`/`panel`, `ToolWindow…background` → `background-alt`/`sidebar`,
  toolbar/menu-bar backgrounds → `header`/`background-win-alt`, `Label.foreground` → `foreground`,
  `Label.infoForeground` → `foreground-subtle`, `Label.disabledForeground` →
  `foreground-subtlest`, `Borders.color`/`Component.borderColor` → `border`,
  `TextField.background` → `input`, `Component.focusedBorderColor`/`focusColor` →
  `input-border-focused`/`ring`, `Button.default…` → `primary`/`primary-foreground`,
  `Button…background` → `secondary`, `Link.activeForeground` → `brand`,
  `List/Tree/Table.selectionBackground` → `selected`, popup/menu backgrounds →
  `popover`/`menu`/`surface`/`card`. Every value must pass `isThemeColorValue`; the result is
  validated with `validateUserColorTheme` and sets only the declared appearance's tokens.
  Editor/terminal colors are the `.icls` scheme's job and are never fabricated from UI colors.
- **Appearance.** The `dark` boolean decides; a file without it is refused instead of guessed,
  exactly like an undeclared VS Code `type`.
- **What is not translated (reported, never approximated).** `icons` overrides (counted),
  `editorScheme` (named; import that `.icls` separately), background images, and non-color `ui`
  leaves (fonts, arcs, widths) are `unsupported`/ignored with reasons; unmapped `ui` color keys
  are listed (capped) as ignored, like every translator.
- **Review before use and provenance.** Same editor, preview, contrast check and **Apply theme**
  flow; nothing applies before **Apply theme**. The report preserves `name`; the file's `author`
  fills the provenance publisher only when the caller supplied none, and a missing license reads
  "not stated" — never invented.

## This slice: Nova themes (CSS theme files, not JSON)

Nova has no theme JSON format: a Nova theme is a CSS-like file (`Themes/*.css` inside a
`.novaextension` bundle; `extension.json` is only the extension manifest) whose selectors are
dotted identifiers (`meta.document`, `meta.text.selected`, `terminal.bright-red`, `keyword`) and
whose declarations use ordinary CSS color properties (`docs.nova.app/extensions/themes`). This
slice translates that real format; the earlier "Nova theme JSON" wording in this spec is corrected
here. The file is parsed as data only — selectors and `property: value` pairs are extracted with
a small scanner and no CSS is ever applied, evaluated or passed through.

- **Entry point.** Settings → Appearance → Color theme gains **Import Nova theme…**. The user
  picks a local `.css` theme file (at most 256 KiB), read through the Local Host's file service.
  Nothing is fetched.
- **Appearance and name.** The `meta` selector's `-theme-interface-style` (`dark`/`light`) decides
  the appearance. When it is absent, Nova's own documented default is light, so the import is
  light and the report notes that the default was used — that is the source format's rule, not a
  guess. The imported theme uses `-theme-display-name` from `meta` when present, otherwise
  `fileLabel` without its extension (shortened to 60 characters with a note when longer).
- **Translation.** Only `meta.*` window/document selectors and the 16 `terminal.*` selectors map
  to Orvlet tokens, through a fixed fallback table: `meta.document` background → `background` (and
  `terminal-bg`, since Nova terminals use the document colors), `meta.text` color → `foreground`
  (and `terminal-fg`), `meta.gutter` color → `foreground-subtlest`, `meta.window` background →
  `background-alt`/`sidebar`, `meta.titlebar` background → `header`/`background-win-alt`,
  `meta.window`/`meta.document` border → `border`, `meta.text.selected` background → `selected`/
  `terminal-selection`, `meta.button.selected` background/color → `primary`/`primary-foreground`,
  `meta.textfield` background/border → `input`/`input-border` (`meta.textfield.active` border →
  `input-border-focused`), and `terminal.black` … `terminal.bright-white` colors → the 16
  `terminal-*` ANSI tokens. Dotted selectors are matched independently of identifier order.
  Named CSS colors, HSB/HSL and Display P3 are normalized to allowed colors; clipped P3
  channels are reported. A flat fill takes precedence over a gradient; otherwise a supported
  gradient reduces to its first color stop with a diagnostic. Only validated color data enters
  the result. Statement at-rules such as `@import` are ignored and reported independently of
  the rules that follow them. No imports are read or fetched.
- **Syntax selectors → editor syntax tokens.** Nova's syntax selectors fill the optional
  `syntax-*` tokens (`specs/themes.md`, "Syntax colors"), one color per palette slot, through a
  fixed fallback table: `keyword`/`keyword.construct`/`keyword.modifier`/`declaration` →
  `syntax-keyword`; `string` → `syntax-string`; `regex`/`string.escape` →
  `syntax-string-special`; `value.number`/`value`/`value.boolean`/`value.null` → `syntax-value`;
  `identifier.constant`/`identifier.core` → `syntax-constant`; `identifier.type`/
  `identifier.type.class`/`identifier.namespace` → `syntax-type`; `identifier.function`/
  `identifier.method` → `syntax-function`; `identifier.property`/`tag.attribute.name`/
  `identifier.key` → `syntax-property`; `identifier.argument`/`identifier.variable`/`identifier`
  → `syntax-parameter`; `tag`/`tag.framework` → `syntax-tag`; `comment` → `syntax-comment`;
  `operator`/`bracket` → `syntax-punctuation`; `processing`/`identifier.decorator` →
  `syntax-meta`. Only the `color` property converts and it must pass `isThemeColorValue`.
  A theme can contain syntax colors alone.
- **What is not translated (reported, never approximated).** Syntax selectors without a palette
  slot (`markup.heading`, `diff.*`, …) or whose color is not a plain CSS color are listed by name
  (capped) in one `syntaxSelectors` piece; syntax font styles and backgrounds are counted in a
  `syntaxStyles` piece. Nova syntax *definitions* (`Syntaxes/*.xml` grammars in a
  `.novaextension`) are a different format — Nova's own regex XML, or Tree-sitter parsers shipped as
  compiled dynamic libraries (native code) — and are not translated: running native parsers is
  refused, and rewriting Nova's regex XML into TextMate rules would be an approximation Orvlet does
  not ship. A Nova language a user needs can be installed as a TextMate grammar from Open VSX
  instead. `-theme-vibrancy`
  and `-theme-accent-color` have no Orvlet owner and are reported when present. `meta.*`
  properties with no token (`text-shadow`, inactive-titlebar styling, button states other than
  `selected`) and any `@`-rule are listed as ignored/unsupported with a reason; an `@`-rule's
  contents are never interpreted.
- **Review before use and provenance.** Same editor, preview, contrast check and **Apply theme**
  flow; nothing applies before **Apply theme**. The report preserves the file label and, when the
  caller supplies them from `extension.json`, the publisher and license; a bare theme file states
  neither, so it reads "License not stated in the source" — never invented. Importing a file the
  user already has for their own use is allowed; Orvlet does not redistribute it.

## This slice: VS Code / Cursor extension manifest inspection (metadata only)

`inspectVsCodeExtensionManifest(value)` reads an extension `package.json` as data and classifies
what it declares. It runs nothing, resolves no path and fetches nothing.

- Identity and provenance (`name`, `publisher`, `displayName`, `version`, `license`, `repository`,
  `engines.vscode`) are copied verbatim; absent fields stay absent.
- `contributes.themes` → `translatable` (each declared theme file can be imported above; the
  manifest's `uiTheme` supplies the appearance when the theme file omits `type`).
- `contributes.keybindings`, `contributes.snippets` → `translatable`: the declared keybinding
  entries and snippet files convert through the snippet and keybinding translators below, each with
  its own per-item report. The manifest alone changes nothing; translation runs on the file or
  entries the user picks, and anything without an honest equivalent stays in the report.
- `contributes.languages`, `grammars`, `iconThemes` → `translatable`: they install through the
  editor add-on owner from an Open VSX package ("Open VSX declarative add-ons" below). A local
  `package.json` alone cannot install them because the grammar and icon files are not opened from a
  manifest; the piece says where to get them.
- `contributes.commands`, `menus`, `views`, `configuration`, `extensionPack`,
  `extensionDependencies` → `metadata-only` (declarations can be listed; their behavior belongs to
  the refused executable part). Each piece names its exact reason and lists what was declared
  (capped): command ids, language ids, grammar scope names, snippet languages/paths, icon-theme
  ids, and — for object-shaped kinds (`menus`, `views`) — a count of the declared groups.
- `contributes.configuration` additionally yields **settings suggestions for review**: every
  declared property that carries a `default` is listed on the piece as
  `suggestions: { key, defaultValue }` (capped, values stringified from the manifest verbatim)
  and summarized in the piece detail. They configure the refused extension code, so they are
  never written to Orvlet settings, never pre-checked and never applicable in the import panel;
  the user may mirror an equivalent Orvlet setting by hand. That is the largest honest
  conversion for this kind — a structured, reviewable report, not a silent apply.
- `main`, `browser`, `activationEvents`, and `contributes.debuggers`, `taskDefinitions`,
  `terminal`, `productIconThemes` → `unsupported` (product icon themes replace interface glyphs from
  an icon font; Orvlet's interface icons are its own and it loads no fonts from other editors). An extension whose only value is
  its code is reported as such; Orvlet does not offer to run it. A user who wants equivalent
  behavior writes an Orvlet extension or adds an MCP server through the existing owners.

## This slice: VS Code / Cursor snippets → Orvlet clips

`translateVsCodeSnippetsFile(text, { language?, fileLabel?, publisher?, license? })` converts a
VS Code/Cursor snippet file (`{ "<name>": { prefix, body, description?, scope? } }`, strict JSON or
the same JSON-with-comments form as theme files, at most 256 KiB) into `ContextualClipInput`s for
the Clips owner. It is pure: it stores, inserts and runs nothing; a future import surface saves the
result through `ContextualClipsService` only after the user reviews the report.

- Each snippet becomes one clip: `title` is the snippet name, `content` is the body (an array body
  joins with newlines), `scope` is `"editor"`, `trigger` is the first `prefix` (further prefixes
  are listed in the report), and `language` is the snippet's first `scope` language, else the
  caller's `language` (further scoped languages are listed; one clip is not silently widened to
  every language). `executeOnTerminalInsert` is always `false`: a translated snippet is text, and
  clip insertion never runs it (`specs/terminal-workbench.md`, "Clips").
- Tabstops convert to the clip placeholder form: `$1` and `${1}` become `${1:}`, `${1:default}`
  keeps its default, and `$0` (the final tabstop, which clips do not have) is dropped with a note.
- Anything clips cannot express makes that one snippet `unsupported`, listed with the construct:
  variables (`$TM_SELECTED_TEXT`, `$CURRENT_YEAR`, `${TM_FILENAME}`, …), transforms
  (`${1/regex/format/}`), choices (`${1|a,b|}`) and nested placeholders. The snippet is skipped,
  never approximated; the other snippets in the file still convert. An empty body is invalid and
  listed the same way. At most 200 snippets convert from one file; the rest are reported.
- Provenance (file label, publisher, license when the caller supplies them) is preserved in the
  report and never invented, exactly as for themes.

## This slice: VS Code / Cursor keybindings → Orvlet shortcut bindings

`translateVsCodeKeybindingsFile(text, …)` (and `translateVsCodeKeybindings(entries)` for the entries
a manifest declares) converts VS Code/Cursor keybinding entries (`{ key, mac?, command, when?,
args? }`) into Orvlet shortcut bindings. It is pure: it changes no setting; a future import surface
applies the result through the existing shortcut-override owner after review, and conflicts with the
user's current bindings are that surface's prompt, not a silent overwrite.

- Only commands with a fixed, unambiguous Orvlet equivalent convert (`workbench.action.showCommands`
  → `openCommandCenter`, `workbench.action.openSettings`/`openSettings2` → `openSettings`,
  `workbench.action.toggleSidebarVisibility` → `toggleSidebar`,
  `workbench.action.terminal.toggleTerminal` → `toggleTerminal`, `workbench.action.zoomIn`/
  `zoomOut`/`zoomReset` → `zoomIn`/`zoomOut`/`resetZoom`, `workbench.action.newWindow` →
  `newWindow`, `workbench.action.openFolder` → `openWorkspace`). Every other command — including
  near-misses like `workbench.action.findInFiles`, which is not Orvlet's in-task find — is
  `metadata-only`: listed, never bound to a different behavior.
- The `mac` key wins over `key` when both are declared (Orvlet desktop is macOS-first); `linux` and
  `win` variants are listed as ignored. Modifiers map `ctrl` → `Ctrl`, `shift` → `Shift`,
  `alt`/`option` → `Alt`, `cmd`/`meta`/`win` → `CmdOrCtrl`, and key names map onto Orvlet's named
  keys (`up` → `ArrowUp`, `esc` → `Escape`, `f5` → `F5`, …). The result must pass
  `serializeShortcutBinding`; a key Orvlet cannot serialize makes that binding `unsupported`.
- Chords (`ctrl+k ctrl+s`), removal entries (`"-command"`), entries with `args`, and entries whose
  command is missing are `unsupported`, each listed. A non-empty `when` clause is `metadata-only`:
  Orvlet cannot evaluate editor contexts, so the binding is reported, not applied everywhere.

## This slice: JetBrains and Nova package inspection (metadata only)

`inspectJetBrainsPluginXml(text)` reads a JetBrains `plugin.xml` descriptor as text (at most
256 KiB; a bounded tag scan, not a general XML parser and never a plugin loader) and
`inspectNovaExtensionManifest(value)` reads a Nova `extension.json` as data. Both return the same
identity + pieces report shape as the VS Code inspector and execute, resolve and fetch nothing.

- JetBrains: `<id>`, `<name>`, `<version>`, `<vendor>` and `<idea-version since-build>` are copied
  verbatim; declared `<depends>`, `<action>` and `<extension>` counts are `metadata-only`. A
  declared `themeProvider` extension is one `translatable` piece: its `.theme.json` file imports
  through the JetBrains UI-theme translator above (the descriptor itself converts nothing). The
  plugin's JVM code is one `unsupported` piece: Orvlet has no JetBrains plugin runtime, and the
  descriptor is never handed to one. A document without `<idea-plugin>` is refused with that reason.
- Nova: `identifier`, `name`, `organization`, `version` and `license` are copied verbatim; declared
  `commands` and `entitlements` are `metadata-only`; `main` and `activationEvents` are `unsupported`
  (Nova extension JavaScript is never run or converted); a top-level field Orvlet does not recognize
  is `unsupported`, listed rather than dropped.
- These inspectors convert nothing themselves; JetBrains `.icls`/`.theme.json` and Nova theme
  files import separately through their translators above.

## Default-populated marketplace (no hidden network, no fabricated content)

On first open the Plugins page already shows real local content: the bundled catalog (only the
plugins that ship in this repository) in the Public segment, and the static suggested-sources list
one explicit **Add** away. This slice keeps that rule and makes the empty Personal segment name the
local cross-editor import path (Appearance → Color theme → Import) so a new user sees every honest
way to add content. Rendering any of this makes no network request, adds no source and invents no
catalog entry, count or endorsement (`specs/plugin-sources.md`, "Suggested sources").

`listBundledStarterCatalog()` is the pure, testable form of that rule for every marketplace surface:
it enumerates only content that already ships in this repository or is already statically listed —
the built-in color themes (`BUILT_IN_THEME_DEFINITIONS`), the default clips
(`DEFAULT_CONTEXTUAL_CLIPS`), the suggested sources (`SUGGESTED_PLUGIN_SOURCES`) and the open
editor add-on registries (`EDITOR_ADDON_REGISTRIES`, kind `editor-registry`: Open VSX color themes,
file icon themes, languages and syntax grammars, snippets and keymaps, below) — and nothing else. Every entry carries its kind, source, license, a translation status from the vocabulary
above, and the permissions using it needs (`"None"` for bundled themes and clips; suggested sources
are `metadata-only` and need the user's explicit **Add**, which is the network operation). The
function reads no file, performs no request and adds no source; a surface that renders it inherits
those properties.

## Curated starter listings (row 1612)

`@orvlet/shared/curated-starter-listings` (`CURATED_STARTER_LISTINGS`) is a short, dated
(`CURATED_LISTINGS_SNAPSHOT_DATE`) hand-picked list of named add-ons from two open registries
only: the official MCP Registry (registry.modelcontextprotocol.io; local stdio servers that need no
account) and Open VSX (declarative color themes, file icon themes, snippets, keymaps and grammars).
Each entry pins the exact version the registry reported on the snapshot date and the SPDX license
the package registry declared for that version (npm or PyPI version metadata for MCP servers, the
Open VSX extension API for extensions), with that URL as evidence. Only licenses on
`CURATED_LISTING_LICENSE_ALLOWLIST` (MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC; every part of
an SPDX expression must be on it) are listed; a "SEE LICENSE IN …" string, a missing license or a
copyleft license leaves the add-on out, never guessed. Vendor marketplaces are not consulted.

`listBundledStarterCatalog()` adds them as kind `curated-listing` ("Starter picks from open
registries — not loaded"): name and version, registry identifier and package, the license with its
date, the permissions using it needs and the exact install path in Orvlet (Settings → MCP → Add
server with a version-pinned command, or the Open VSX search for that kind, where the license is
shown again before use). Listing them makes no request and installs nothing. Refreshing the
snapshot is a code change that re-reads each registry's metadata.

## Open VSX color themes (row 1612: another editor ecosystem, searchable on request)

Open VSX (`https://open-vsx.org`, operated by the Eclipse Foundation) is a published, open
registry of VS Code-format extensions with a documented public API. It is the one other-editor
registry Orvlet lists. Vendor-operated marketplaces whose terms limit use to their own products
(for example the Visual Studio Marketplace) are not listed, scraped or contacted, and no other
catalog is mirrored or bundled.

- **Listing (no network).** The starter catalog shows **Open VSX color themes** in an "Other
  editors' open registries — not loaded" group: source "Eclipse Foundation — open-vsx.org",
  license "Each extension keeps its own license, shown before you use a theme", permissions
  "None until you search…", status `translatable`, labeled **Not loaded**. It names where it is
  used (Settings → Appearance → Color theme → **Find on Open VSX…**).
- **Search (explicit).** Showing the panel makes no request. **Search** sends one GET from the
  Local Host (`IPluginManagementService.searchOpenVsxThemes`, the Host network transport, so the
  proxy settings apply) to the fixed URL `https://open-vsx.org/api/-/search?query=…&category=Themes&size=20`
  (query trimmed to 100 characters, `redirect: "error"`, 30-second timeout, 2 MiB response cap).
  The response is runtime-validated (`@orvlet/shared/open-vsx`); malformed entries are counted as
  skipped, never repaired. Each result shows display name, `namespace.name`, version,
  description, Open VSX's own "verified publisher" flag (shown as Open VSX's claim, not
  Orvlet's) and a Deprecated label. No ranking, download counts, ratings, telemetry or caching.
- **Get themes (explicit).** One package read on the Local Host
  (`fetchOpenVsxThemePackage`): the package detail (`/api/<namespace>/<name>`, identifiers
  checked against the registry's shape, the response must name the requested package), then the
  `.vsix` download with redirects followed by hand, at most 3, each only to `https` on
  `open-vsx.org` or `openvsx.eclipsecontent.org` (any other host is refused before it is
  contacted), at most 20 MiB, held in memory only. The archive is parsed with the bounded MCP
  Bundle ZIP reader; only `extension/package.json` and the JSON files its `contributes.themes`
  declares (normalized paths inside `extension/`, at most 12, each at most 256 KiB) are
  decompressed. Extension code, grammars, icons and every other entry are never decompressed,
  written or run; the panel lists what was not read (extension code, other `contributes` kinds)
  and skipped themes with reasons (`.tmTheme`, missing file, path outside the extension).
  Nothing is written to disk and nothing is installed.
- **License and review.** The registry's `license` for that version is shown verbatim before a
  theme is used ("License not stated by Open VSX" when absent — never invented). **Review in
  editor** runs `translateVsCodeThemeFile` with the package's `uiTheme`, the namespace as
  publisher and that license, and fills the ordinary custom-theme draft and import report; the
  app changes only on **Apply theme**. The theme stays the user's local copy for their own use;
  Orvlet does not redistribute it.
- **Offline mode** (Settings → Privacy & network) refuses both operations before any request.
- **Remote Hosts.** The operations are optional service methods; a Host without the network
  dependency does not offer them and the panel says the local Host is needed.

## Open VSX declarative add-ons (rows 1610/1612: every declarative kind, installable on request)

The Open VSX search above also serves the remaining declarative kinds, from Plugins → **Import from
another editor** → "Or find one on Open VSX". Showing it makes no request.

- **Search (explicit).** A kind selector — File icon themes, Languages and syntax grammars,
  Snippets, Keymaps — picks the registry category (`Themes`, `Programming Languages`, `Snippets`,
  `Keymaps`; `OPEN_VSX_KIND_CATEGORIES`) for one GET to the same fixed search URL with the same
  limits, from the Local Host (`IPluginManagementService.searchOpenVsxAddons`).
- **Review (explicit).** `fetchOpenVsxAddonPackage` reads one package exactly like the color-theme
  read (same detail check, host-restricted redirects, 20 MiB cap, in-memory bounded ZIP reader),
  and decompresses only `extension/package.json` and the files its `contributes` declares for
  color themes, icon themes, grammars and snippets (`selectDeclaredAddonFiles`; normalized paths
  inside `extension/`, at most 24 per kind) plus the image files an icon theme references (each
  at most 64 KiB; larger ones are recorded by size, never read). Keybindings come from the manifest
  itself. Declared languages are copied as data. Everything else — extension code, language
  configuration files, unreferenced files — is never decompressed, written or run; the review
  lists it as "Not read". At most 48 MiB is decompressed per package.
- **One review, existing owners.** `reviewOpenVsxAddonPackage` (pure) turns the package into the
  import panel's per-item list: each snippet → an Orvlet clip (a file declared for several
  languages is read once; its clips take the first language and the report names the others),
  each keybinding → the VS Code keybinding translator's item, each grammar → a grammar add-on, each
  icon theme → a file icon theme add-on, each color theme → a pointer to Appearance → Find on
  Open VSX (Apply theme stays the only color change), and every skipped file and unread kind →
  an `unsupported` item. Conflicts are flagged and start unchecked: an existing clip title, a key
  bound to another command, an add-on already installed (reinstalling replaces it), and a grammar
  extension a bundled Tree-sitter grammar keeps highlighting.
- **License and apply.** The registry's license for that version is shown verbatim at the top of
  the review ("License not stated by Open VSX" when absent) and carried as provenance on every
  clip, binding report and add-on. **Apply** saves checked clips through the clips owner, applies
  checked bindings through `shortcutBindings`, and installs checked add-ons through the editor
  add-on store; per-item outcomes replace the list. Installing an icon theme never activates it.
- Offline mode refuses search and review before any request, as for color themes.

## Editor add-on owner: syntax grammars and file icon themes

The Local Host's editor add-on store (`createEditorAddonStore`) owns installed grammars and icon
themes and the active icon theme choice: `state.json` (installed ids, active icon theme) and one
`addons/<sha256(id)>.json` per add-on under the Orvlet data root (`editor-addons/v1`). Writes are
serialized and atomic. Every install from the renderer and every read from disk is validated with
`validateEditorAddon` (strict shapes, identifier patterns, size limits: grammar rules ≤ 1 MiB,
icon theme ≤ 16 MiB and ≤ 2,500 icons, at most 64 grammars and 16 icon themes); a stored record
that no longer validates is skipped and logged, never repaired. Records are data only: a grammar is
plain JSON rules (no `__proto__`/`constructor`/`prototype` keys, bounded depth and size); an icon
is a `data:image/(svg+xml|png|webp|gif|jpeg);base64,…` URI and is only ever shown through `<img>`,
which runs no script. Each record keeps its provenance (Open VSX package id, version, publisher and
verbatim license, or "not stated"). Service methods (`listEditorAddons`, `readEditorAddon`,
`installEditorAddon`, `removeEditorAddon`, `setActiveFileIconTheme`) are optional; a Host without
the store does not offer them. Plugins → **Installed editor add-ons** lists each add-on with its
source and license, a **Remove** action, and the **File icons** choice (Orvlet built-in icons by
default). The renderer caches what the Host returned and refreshes after its own changes; other
windows pick changes up the next time they load the list.

## Languages and TextMate grammars

- **Translation.** `translateVsCodeGrammarContributions` pairs each declared grammar with its
  declared language. A grammar becomes an add-on when it names a language that declares file
  extensions or names and its file is readable: JSON (with comments) or the XML property-list
  `.tmLanguage` form, read by `parsePlistXml` (dict, array, string, integer, real, true, false
  only; entities, internal DTDs, `date`/`data` and prototype keys are refused). YAML grammars are
  reported. The add-on carries the language id, first alias as label, lowercase extensions, file
  names, scope name and rules.
- **Reported, not installed.** Injection grammars (`injectTo`; Orvlet highlights each file with one
  grammar), grammars naming no language (embedded-only), languages with no files or no readable
  grammar, and language configuration files (comment/bracket/indent rules; Orvlet's editor keeps
  its own editing behavior). A grammar's `include`s of other scopes are named in its item; regions
  using a grammar that is not installed stay plain text. `embeddedLanguages` is noted and unused.
- **Use.** The file editor highlights matching files in a worker (`specs/file-editor.md`,
  "Installed TextMate grammars"); bundled Tree-sitter languages keep their grammar.

## File icon themes

- **Translation.** `planVsCodeIconThemeAssets` parses the icon theme JSON and lists the images its
  `iconDefinitions` reference by `iconPath` (resolved against the theme file, inside
  `extension/`, SVG/PNG/WebP/GIF/JPEG only); `buildVsCodeIconTheme` builds the add-on from those
  images as data URIs and the theme's `file`, `folder`, `folderExpanded`, `fileExtensions`,
  `fileNames`, `folderNames`, `folderNamesExpanded` and `languageIds` associations (names and
  extensions lowercased, language ids verbatim), plus the `light` variant.
- **Reported, never approximated.** Icons drawn from an icon font (`fontCharacter`, `fonts`), paths
  leaving the extension folder, other image types, images over 64 KiB, missing files, associations
  to any of those (they fall back to Orvlet's icons), `rootFolder*` (the file tree has no root
  row), `highContrast` variants and `hidesExplorerArrows`.
- **Use.** With an icon theme chosen, each file-tree row resolves its icon with
  `resolveThemeFileIcon` in VS Code's documented order — folders: `folderNamesExpanded` (when
  open) → `folderNames` → `folderExpanded` → `folder`; files: `fileNames` → `fileExtensions`
  (longest compound extension first, `d.ts` before `ts`) → `languageIds` → `file` — with the `light`
  associations first while the app is light. A file's language id comes from installed grammars'
  declarations, then a fixed table of VS Code's built-in language ids and their default
  extensions (`VS_CODE_DEFAULT_LANGUAGE_FILES`). When the theme has no icon, the built-in icon is
  used; folders show an icon only when the theme gives one. Rows from the theme carry
  `data-icon-theme="installed"`.

## JetBrains keymaps

`translateJetBrainsKeymapFile` (Plugins → Import from another editor → **JetBrains keymap
(.xml)**) reads a keymap file as text with a bounded tag scan (no DOM, no DTD or entities; ≤ 256
KiB) and returns the same keybinding translation shape as the VS Code translator, so conflicts,
selection and apply are identical (`shortcutBindings`, steal only when explicitly checked).

- Only actions in `JETBRAINS_ACTION_EQUIVALENTS` convert: `GotoAction` → `openCommandCenter`,
  `ShowSettings` → `openSettings`, `ActivateTerminalToolWindow` → `toggleTerminal`,
  `ZoomInIdeAction`/`ZoomOutIdeAction`/`ResetIdeZoom` → `zoomIn`/`zoomOut`/`resetZoom`. Editor
  actions that act on a different object in Orvlet (`Find`, `Back`, `CloseContent`, …) are
  `metadata-only`, never bound to a different behavior.
- Keystrokes map `control` → `Ctrl`, `shift`, `alt` → `Alt`, `meta` → `CmdOrCtrl`, `altGraph`
  → `AltGr`, and JetBrains key names (`COMMA`, `OPEN_BRACKET`, `F7`, `UP`, …) onto Orvlet keys; a
  key Orvlet cannot serialize, a two-keystroke chord, mouse/gesture shortcuts and empty actions
  (which remove inherited shortcuts) are reported. The first convertible shortcut of an action is
  used; further ones are listed. The `parent` keymap is named in a note and never followed.

## Per-ecosystem state after this slice

| Ecosystem | usable now | translatable | metadata-only | unsupported |
| --- | --- | --- | --- | --- |
| VS Code | MCP servers via the MCP Registry draft; Claude Code-format marketplaces are a different, already-supported format | Color themes (`colors` → Orvlet tokens; common TextMate and semantic colors → syntax tokens), from a local file or searched on Open VSX; snippet files → clips and keybindings for commands with an Orvlet equivalent → shortcut bindings, from local files or Open VSX packages; languages + TextMate grammars (JSON and `.tmLanguage`) → installed syntax grammars; file icon themes (image icons) → installed file-tree icon themes; declared commands → a generated Orvlet extension skeleton (row 1611, class 1) | Extension manifests: command/menu declarations and `configuration` defaults as review-only suggestions; keybindings with a `when` clause or no Orvlet-equivalent command; embedded-only grammars; language configuration files | Extension `main`/webviews/debuggers/tasks/language servers; per-scope distinctions beyond the syntax palette; injection grammars; font-glyph icons and product icon themes; snippet variables/transforms/choices; keybinding chords |
| Cursor | Same as VS Code for shared formats (themes, MCP) | Color themes, snippets, keybindings, grammars and icon themes (same translators; Cursor installs from Open VSX too) | Same manifest inspection | Cursor-rule and proprietary agent formats have no Orvlet owner; extension code as VS Code |
| JetBrains IDEs | — (no runtime compatibility is claimed) | `.icls` editor color schemes (editor/console colors → Orvlet tokens); `.theme.json` UI themes (UI colors → Orvlet tokens, one appearance); keymap XML (actions in the equivalence table → shortcut bindings) | `plugin.xml` identity and declared action/extension counts (`inspectJetBrainsPluginXml`); keymap actions without an Orvlet equivalent | JVM plugin jars and IDE services; icon overrides and background images in `.theme.json`; per-scope syntax attributes and font/effect styles; keymap chords, mouse shortcuts and inherited parents |
| Nova | — (no runtime compatibility is claimed) | Theme CSS files (`meta.*` window/document + `terminal.*` colors → Orvlet tokens; syntax selectors → the `syntax-*` editor tokens; there is no Nova theme JSON) | `extension.json` identity, declared commands and entitlements (`inspectNovaExtensionManifest`) | Nova extension JavaScript runtime and assistant APIs; Nova syntax definitions (regex XML and compiled Tree-sitter libraries); syntax selectors without a palette slot and font styles; vibrancy/system-accent switches |
| Claude Code / Agent Skills / MCP | Marketplaces, skills, plugins, MCP Registry drafts, `.mcpb` bundles (existing owners) | Registry `server.json` → MCP draft (existing) | — | Components Orvlet does not implement keep their existing diagnostics |

## This slice: import surface for snippets, keybindings and manifests (rows 1610/1612 UI)

The Plugins page gains an **Import from another editor** panel and a **Included with Orvlet**
starter-catalog section. Both are local-only: rendering them makes no network request, adds no
source and reads no file until the user picks one.

- **Orchestration (pure).** `@orvlet/shared/cross-editor-import`
  (`runCrossEditorImport(kind, text, options)`) dispatches an explicitly chosen kind
  (`vscode-snippets`, `vscode-keybindings`, `vscode-manifest`, `jetbrains-manifest`,
  `nova-manifest`) to the existing translators/inspectors and normalizes the outcome into one
  per-item result list: each item carries a label, a status from the vocabulary above, a
  human-readable detail, whether it can be applied, whether it is selected by default, and a
  conflict note when it would collide with what the user already has (an existing clip title, or
  a key combination already bound to another Orvlet command, including duplicates inside the
  file itself). Conflicting and non-applicable items are never selected by default. The function
  stores, applies, fetches and executes nothing; invalid JSON/XML and oversized files return the
  underlying translator's refusal as the result error with an empty item list.
- **Review before use.** The panel lists every item with its status and detail before anything is
  saved. Snippets save only through the existing clips owner
  (`ITerminalWorkbenchService.saveClip`, backed by `ContextualClipsService`) and only for items
  the user left checked; `executeOnTerminalInsert` stays `false`. Keybindings apply only through
  the existing shortcut-override settings owner (`shortcutBindings`), appending non-conflicting
  bindings; a conflicting binding the user explicitly checks replaces the conflicting command's
  binding (the same steal semantics as the shortcut recorder), never silently. Manifest kinds
  are report-only: their items have no apply action, and foreign executable pieces stay
  `unsupported`. A manifest report also shows **Code and commands** — the row 1611 executable
  plan and, when commands/actions are declared, an optional generated Orvlet extension skeleton
  the user reviews and saves themselves (`specs/cross-editor-executable-translation.md`,
  "Class 1"); no foreign code is copied or run. Per-item apply outcomes (saved / failed with the owner's error) replace the
  preview list after applying, so a partial failure is visible item by item.
- **No silent execution, no fetching.** The file is read through the Local Host's file service
  after the user picks it (256 KiB cap, the translators' own limit). Nothing in the file is run,
  resolved or fetched; a manifest's declared theme/snippet files are not opened automatically —
  the user imports those files separately through the same panel or Appearance.
- **Starter catalog rendering.** The Plugins page renders `listBundledStarterCatalog()` in an
  **Included with Orvlet** section on first open, grouped as bundled themes, bundled clips and
  suggested sources, each entry with its source, license, status and permissions. Bundled
  entries are labeled included/no-download and name where they are used (Appearance for themes,
  the clip picker for clips). Suggested sources are labeled not loaded: they render from static
  bundle data only, and their **Add** button calls the same explicit add-source operation as the
  sources dialog — that click is the only network operation. A local search box filters the
  already-rendered entries in memory (`searchBundledStarterCatalog`); it fetches nothing. No
  entry, count or endorsement beyond the catalog function's output may be shown.

## Next slices (in order; each needs its owner first)

1. Plugin `themes/*.json` also accepting a VS Code theme file through the same translator, with the
   report shown next to **Preview** before the draft is filled.
2. VS Code `tokenColors` and JetBrains text attributes filling the `syntax-*` tokens through
   canonical-scope tables, with the existing fallback-only behavior kept for the directly-slotted
   scopes.
3. Installing grammars and icon themes from a local `.vsix` the user already has (the same reader,
   without the registry).

## Acceptance

1. Importing a dark and a light VS Code theme fills the editor with a schema-valid Orvlet theme for
   that appearance only; preview and contrast behave as for any theme file; nothing applies before
   **Apply theme**.
2. Invalid color values, unmapped `colors` keys, `tokenColors` and `semanticTokenColors` are each
   reported with reasons; no invalid value reaches a CSS variable.
3. A theme file with comments/trailing commas imports; a `//` inside a string value survives.
4. Provenance (theme name; publisher/license when supplied) is preserved in the report; a missing
   license reads "not stated", never a guessed license.
5. Manifest inspection classifies themes, keybindings and snippets as `translatable`, and `main`
   as `unsupported`, for theme-only and code extensions alike, without executing or fetching
   anything.
6. Rendering the Plugins page (including the empty Personal segment) makes no network request and
   shows only bundled, installed or statically suggested content.
7. A VS Code snippet file becomes editor clips that `parseClipPlaceholders`/`renderClipWithValues`
   handle unchanged, with `executeOnTerminalInsert: false`; a snippet using a variable, transform,
   choice or nested placeholder is skipped and listed, and the rest of the file still converts.
8. A VS Code keybinding for a command in the equivalence table becomes a binding
   `isValidShortcutBinding` accepts for that Orvlet command; a `when` clause, an unmapped command,
   a chord, a removal entry and an unserializable key are each reported and produce no binding.
9. A JetBrains `plugin.xml` and a Nova `extension.json` yield verbatim identity, `metadata-only`
   declaration counts/commands/entitlements and an `unsupported` executable piece; neither
   inspector executes, resolves or fetches anything, and a non-JetBrains document is refused.
10. `listBundledStarterCatalog()` returns exactly the built-in themes, the default clips and the
    suggested sources — every entry with source, license, status and permissions — and nothing
    else.
11. Importing a dark (Darcula-parent) and a light (Default-parent) `.icls` scheme fills the editor
    with a schema-valid theme for that appearance only; syntax attributes, font/effect types,
    inheritance and unmapped colors are reported; a scheme with a DTD or an unknown parent is
    refused; nothing applies before **Apply theme**.
12. Importing a Nova theme CSS file maps its `meta.*` and `terminal.*` colors into a schema-valid
    theme (appearance from `-theme-interface-style`, Nova's light default noted when absent);
    syntax selectors, vibrancy/accent switches, named/`hsb()`/gradient values and `@`-rules are
    reported and never carried into CSS; nothing applies before **Apply theme**.
13. Tests: `packages/ui/test/crossEditorTranslation.test.ts` (translation, JSONC handling, refusal
    cases, manifest classification, provenance, snippet/keybinding translation, JetBrains/Nova
    inspection, starter catalog; `.icls` XML and Nova CSS translation with small original fixtures
    written for these tests, never copied vendor sample assets).
14. `runCrossEditorImport` returns one item per snippet/keybinding/manifest piece with its status;
    a clip-title collision and a key already bound to another command (or duplicated in the file)
    are flagged as conflicts and not selected by default; manifest items are never applicable;
    an invalid file yields the translator's error and no items.
15. The Plugins page import panel shows the per-item report before applying; applying snippets
    saves only checked clips through the clips owner with `executeOnTerminalInsert: false`, and
    applying keybindings writes only checked bindings through `shortcutBindings` (conflicts only
    when explicitly checked). Rendering the panel reads no file and makes no request.
16. The Plugins page **Included with Orvlet** section renders exactly
    `listBundledStarterCatalog()` (bundled entries labeled included, suggested sources labeled
    not loaded with **Add** as the only network operation); searching it filters in memory only.
    Tests: `packages/ui/test/crossEditorImport.test.ts`,
    `packages/ui/test/crossEditorImportPanel.test.tsx`,
    `packages/ui/test/crossEditorImportApply.test.tsx` (the wired apply paths — shortcut
    append/steal owners, theme Apply, report-only manifests — run with
    `--experimental-test-module-mocks`) and
    `packages/ui/test/crossEditorCleanProfile1612.test.tsx` (clean-profile first open with
    empty settings: fetch/XHR trapped to fail on any call while every catalog entry renders
    with source/license/permissions, then one suggested entry through its preview/Add gate
    into the ordinary add-source owner — nothing added before the explicit click).
17. A VS Code theme maps supported TextMate and semantic colors to syntax slots without
    overwriting UI roles. A token-only theme imports, and bounded package includes support
    inheritance while reporting cycles, missing files, and paths outside the package.
18. A JetBrains `.theme.json` (flat and nested `ui` keys, palette references resolved in-file)
    becomes a schema-valid single-appearance theme from its `dark` flag; a file without `dark`
    is refused; `icons`, `editorScheme`, background images and non-color `ui` leaves are
    reported; nothing applies before **Apply theme**.
19. Manifest inspection lists declared command/language/grammar/snippet/icon-theme items with
    the exact no-owner reason per kind; `configuration` properties with a `default` appear as
    review-only `suggestions` that are never applicable or pre-checked in the import panel; a
    JetBrains `themeProvider` is `translatable` toward the `.theme.json` import.
20. Open VSX search for icon themes, languages, snippets and keymaps uses only the fixed host and
    the kind's category, and is refused offline; reviewing a package decompresses only
    `package.json`, declared color/icon theme, grammar and snippet files and the images an icon
    theme references (code entries with broken checksums never break a read); the registry license
    is shown verbatim and carried as provenance; a missing license reads "not stated".
21. The package review yields one item per snippet, keybinding, grammar, language, icon theme,
    skipped file and unread kind; clip-title, key, reinstall and Tree-sitter conflicts are flagged
    and start unchecked; Apply saves clips, applies bindings and installs add-ons only for checked
    items, through their owners, and never activates an icon theme.
22. Grammars in JSON and XML property-list form become validated grammar add-ons for their declared
    languages; injection, language-less and unreadable grammars and language configuration files
    are reported; entities, internal DTDs, prototype keys and YAML are refused.
23. The file editor highlights a file claimed by an installed grammar in a worker with Orvlet's
    palette (`textmate:<scope>`), drops stale results, falls back when the worker fails or stalls,
    and keeps bundled Tree-sitter languages on their own grammar.
24. An installed icon theme, once chosen under File icons, gives file-tree rows its images in VS
    Code's association order (light variant while light); fonts, root-folder icons, oversized or
    escaping images are reported; records with non-image data URIs are refused by the store.
25. The editor add-on store validates every install and read, skips corrupted records, refuses to
    activate anything but an installed icon theme, and clears the choice when that theme is
    removed.
26. JetBrains keymap actions in the equivalence table become bindings with the same conflict and
    apply rules as VS Code keybindings; other actions, chords, mouse shortcuts, empty actions and
    unserializable keys are reported; a DTD is refused; the parent keymap is named, not followed.
27. A syntax-only Nova theme imports; reordered dotted selectors, display names, normalized
    colors, and gradient diagnostics survive a preceding ignored `@import`. The editor palette
    uses the translated `syntax-*` tokens.
    Tests: `tests/cross-editor-addons.row1610-1612.test.ts`,
    `packages/ui/test/editorAddons1610.test.tsx`, and the real-app fixture
    `tests/fixtures/cross-editor-real-app.row1610-1612-addons.mjs`.
