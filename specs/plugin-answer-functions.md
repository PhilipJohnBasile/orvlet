# Plugin answer-card functions (row 1955)

## Goal

An installed and enabled plugin may declare **pure answer-card functions** as a typed declarative
table. A `tool` answer card (specs/answer-tools.md) can call one from its bounded expression
language, show the typed result, and the plugin inventory lists every declared function. A
disabled plugin's functions are refused, and a declaration can never run JavaScript, touch I/O,
read the clock, or reach another plugin's table.

This is an Orvlet implementation. No Thesys / OpenUI source or package is used; the comparison
source is named in the row's evidence only.

## Declaration

The plugin manifest (`plugin.json`, the format of `specs/plugin-sources.md`) may carry
`answerCardFunctions`: an array of at most 16 entries. Each entry is:

```json
{
  "name": "discounted_total",
  "description": "Total after a percentage discount.",
  "arguments": [
    { "name": "total", "type": "number" },
    { "name": "percent", "type": "number" }
  ],
  "returns": "number",
  "format": "currency",
  "body": ["mul", "$total", ["sub", 1, ["div", "$percent", 100]]]
}
```

- `name` matches `[a-z][a-z0-9_]{0,31}` and is unique in the table.
- `description` is 1–200 characters of plain text.
- `arguments` holds 0–4 entries, each with a unique `name` (`[a-z][a-z0-9_]{0,31}`) and a type:
  `number`, `text` or `boolean`.
- `returns` is one of the same three types.
- `format` is optional: `plain` (default), `currency`, `percent` or `date`. `currency` and
  `percent` require `returns: "number"`; `date` requires `returns: "text"`.
- `body` is one bounded expression. It is data, never code.

An invalid entry is listed in the inventory with its first error and is not callable; the other
entries remain usable. More than 16 entries, duplicate names, unknown fields or a body that fails
the rules below make that entry invalid. Nothing is guessed or repaired.

### The body expression

The body is the same declarative expression language as `tool` cards (specs/answer-tools.md,
"Expressions"):

- a number, text, boolean, `null`, or `[function, ...arguments]`;
- `$name` refers to one declared argument; `$item` and `$index` are refused;
- only the functions of `TOOL_FUNCTIONS` are available (`add`, `if`, `concat`, `formatDate`, …),
  never `plugin` itself, so a plugin function cannot call another plugin function;
- at most 64 nodes and depth 10 (the card limits) and at most 20,000 evaluation steps;
- a body that gives *unavailable* (a limit, a type error, division by zero) makes the call
  unavailable; nothing is thrown into the renderer.

The result is checked against `returns` at call time. A mismatch, an argument of the wrong type, a
missing argument, or a body over the limits is refused with a readable message; the card shows
"—" for an unavailable value, the same as every other answer-card expression.

## Answer-tool path

`tool` card expressions gain one function: `plugin`.

```
["plugin", "<plugin id>::<function name>", <argument>, ...]
```

- The first argument must be a literal string. The remaining 0–4 arguments are ordinary
  expressions, so a card can pass `$state`, `$item` or a nested function result. `plugin` takes 2
  to 6 elements in total (the reference plus at most four arguments).
- The renderer resolves the reference against the answer functions of the **enabled** plugins of
  the workspace. A reference to a disabled, uninstalled, unknown or invalid function evaluates to
  unavailable and never falls back to host code.
- The function runs in the renderer's bounded evaluator; it has no I/O, clock, randomness beyond
  the card's seed, network, file access, tool call or approval. It is pure data in, data out.
- Result rendering uses the declared `format`: plain uses the normal card text, currency uses the
  ISO code the function returns only as a number (the card supplies the code through its own
  `currency` call if it needs one), `percent` appends `%` with at most two decimals, and `date`
  keeps `YYYY-MM-DD` text.

The `AnswerCard` tool description tells the model the call shape (`["plugin", "<pluginId>::<name>", ...]`).
The model finds the references in the plugin inventory; a reference to a disabled plugin is
unavailable. The description never names a plugin or function itself.

## Host API

`IPluginManagementService` gains:

- `listPluginAnswerFunctions({ workspacePath, workspaceIdentity? })` →
  `{ functions: [{ pluginId, pluginName, reference, name, description, arguments, returns, format?,
  error? }] }`. Only enabled, installed plugins are read. An invalid entry stays listed with its
  error and is not callable.
- `callPluginAnswerFunction({ workspacePath, workspaceIdentity?, pluginId, name, arguments })` →
  `{ value, text }`. Refused for a disabled plugin ("This plugin is not enabled."), an unknown or
  invalid function, and wrong argument types. The call is pure and runs on the Host; it has no
  side effects.

## Inventory

The plugin inventory (`plugins/list`, `plugins/describe`) lists each valid function under the
**Functions** component group, with `name(arguments) → returns` as its description. The same
listing carries `answerCardFunctions` (name, types, format, error) so Settings can show the
declaration without reading the plugin root again. An invalid entry is shown with its error.

## Limits

- No JavaScript, `eval`, `Function`, dynamic import, HTML, URL or style string is accepted in any
  field; unknown fields are refused.
- The table cannot read plugin storage, the plugin database, MCP servers, files, environment,
  credentials or the network, and cannot call tools or approvals.
- Functions are per plugin and are matched by the plugin's unique id, never by its display name.
- Removing or disabling a plugin removes its functions from the list and makes every existing card
  reference unavailable; no card state is rewritten.

## Verification

- `packages/shared/test/pluginAnswerFunctions.row1955.test.ts`: table validation (names, types,
  formats, limits, unknown fields, duplicate names, `$item`, `plugin` recursion, JavaScript-shaped
  bodies), argument/result checking, formatting, determinism and unavailability.
- `packages/services/test/pluginAnswerFunctions.row1955.test.ts`: a real plugin manifest on disk,
  listed only while enabled, the inventory field, `callPluginAnswerFunction` refusing a disabled
  plugin and wrong arguments, and the same plugin after a restart.
- `packages/shared/test/answerToolPluginFunction.row1955.test.ts`: a real `tool` card parsed by
  `toolComponentSchema` with `["plugin", …]`, evaluated with and without the enabled table.
- `apps/orvlet-cli/packages/adapters/test/plugin-answer-functions.row1955.test.ts`: the manifest
  reader and component enumeration show the declared functions.
