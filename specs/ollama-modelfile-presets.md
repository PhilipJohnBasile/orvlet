# Ollama Modelfile presets

## Scope

Settings → Local models → Orvlet Engine → Presets is the editor and durable owner for the Engine's
model defaults. It can import and export the subset of Ollama Modelfile data that Orvlet represents;
it does not create an Ollama model. `POST /api/show` renders the effective Engine preset for the
requested model or alias.

Ollama's format also supports prompt templates, licenses, message history, adapters and other
directives. Orvlet cannot represent those in a preset. Import must reject an unsupported directive
or parameter instead of dropping it. This supported subset is `FROM`, `SYSTEM`, and `PARAMETER`
values `temperature`, `top_p`, `top_k`, `min_p`, `repeat_penalty`, `seed`, `num_ctx`,
`num_predict` and repeated `stop`. These values map to the existing preset fields; `SYSTEM` maps to
`systemPrompt`, and each `stop` maps to `stopSequences`.

`FROM` must exactly match a locally available chat model. Paths, URLs, hub repositories that are
not installed, and remote resolution are refused. A user-selected Modelfile is bounded to 64 KiB.
The parser accepts comments, blank lines, plain directive values, double-quoted values and
triple-quoted multi-line `SYSTEM`/`stop` values. It requires one `FROM`, rejects duplicate
single-valued directives/parameters and rejects malformed quoting. `SYSTEM` may be multi-line; its
text is preserved. `SYSTEM` and `stop` values containing the triple-quote delimiter are refused on export and
`/api/show`, whether single-line or multi-line. Export shows a visible error; the read-only API
returns its existing unrepresentable-preset error.

## Ownership and request order

- Main's persisted `orvletEnginePresets` setting owns the saved values. The UI form is an unsaved
  draft until the user saves it. Import validates the whole file before replacing the Modelfile
  fields in that draft and preserves Orvlet-only preset options.
- Saving follows the existing UI hook → Settings service → Main persistence → Engine configure
  path. The Engine applies a preset's `systemPrompt` only when a request contains no system message;
  a request's non-empty stop list and explicit sampling values take precedence over saved defaults.
- `/api/show` remains authenticated and read-only. It resolves the model/alias and reads the
  matching Engine preset, without loading a model, generating output, or entering inference
  admission.
- Import uses the existing user-selected local-file and Local Host file-read interfaces. Export
  uses the existing `IPlatformService.saveFile` chooser. Neither operation contacts Ollama or
  another service.

## Failure and permission behavior

Cancelling file selection leaves the draft unchanged. The UI shows an error and keeps the current
saved preset unchanged if the file is too large or unreadable, a directive/parameter is unsupported,
a value is invalid, or `FROM` does not resolve locally. Export cancellation does not change the
preset; save failures are shown. Prompt text is private configuration: it is not logged.

The Engine continues to refuse `/api/create`, `/api/push` and `/api/delete`; importing or exporting a
Modelfile never loads, copies, downloads, packages or executes model weights. No new network,
provider authorization, IPC or persistence store is introduced.

## Verification

Pure parser/renderer tests cover accepted values, stable round trips, local model resolution,
unsupported directives, invalid values and size bounds. Settings tests cover form/schema round trips
and preservation of Orvlet-only options. Native tests cover preset default precedence and the
authenticated `/api/show` response. The isolated preset Electron fixture covers import, export,
save/reopen and restart persistence without modifying the user's profile.

Format reference: [Ollama Modelfile reference](https://github.com/ollama/ollama/blob/main/docs/modelfile.mdx).
