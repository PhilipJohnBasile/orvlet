# Ollama custom model editor (v153 row 1100)

## Scope

Settings → Local models offers an editor on Ollama chat-model rows. The user composes an Ollama
Modelfile from that already-installed model, reviews the generated text, and explicitly packages it
as a new, uniquely named model on the same Ollama server. The editor includes an optional system
prompt, repeated stop sequences, and the numeric `PARAMETER` fields represented by the existing
Ollama Modelfile serializer. The form draft belongs to the open editor and is discarded on cancel.

The editor does not run for mlx-serve, the Orvlet Engine, or other runtimes. `FROM` is the model on
whose row the user opened the editor; it is not a path, URL, or remote repository. The generated
Modelfile contains only supported `FROM`, `SYSTEM` and `PARAMETER` directives. Unsupported Ollama
directives are not exposed or silently emitted.

## Ownership and request order

- `LocalModelRow` owns only whether its editor is open and the in-progress form values. It does not
  persist a second model catalog or retry state.
- The UI validates and renders the draft locally, then calls `providerSettingsService` only after
  the user presses **Create model**. The existing Host-side local-runtime operation validates the
  target URL, permits Ollama only, checks the target name against the server's current model list,
  and sends one `POST /api/create` with the current structured fields (`model`, `from`, optional
  `system`, `parameters`, and `stream: false`). The previewed Modelfile directives map to that
  structured request; no local path or arbitrary file content is sent to Ollama.
- Names already in Ollama's current model list are refused so packaging does not silently replace
  them in the normal case. Ollama's create API has no atomic create-if-absent option, so another
  Ollama client could race the list check and create the same name. To create another revision, the
  user chooses a new name. A successful response closes the editor and refreshes the runtime list; a
  failed response keeps the draft open and shows an error.
- The Modelfile text and prompt are not logged. No new settings, IPC channel, credential, download,
  or retry behavior is introduced.

## Failure behavior

Invalid fields, an unrenderable prompt, unsupported target runtime, unsafe/non-local endpoint,
duplicate model name, failed list check, or failed create request produce a visible error. A
cancelled editor has no server effect. Ollama's response is the packaging result; this workflow does
not claim model quality or successful inference.

## Verification

Focused tests cover canonical Modelfile rendering in the editor and the Host service's local Ollama
request, duplicate-name refusal, and error handling. Aggregate typecheck, lint, architecture,
English and workspace-freshness checks remain root-owned.

Executed 2026-10-13 on main ba897dfbe: `tests/fixtures/ollama-modelfile-real-app.mjs` in the real
Electron app against a disposable genuine Ollama (random loopback port, own HOME and models folder,
base imported from a local GGUF) created a model from the editor, `/api/show` reported the system
prompt, temperature, seed and stops, and one `/api/chat` returned text. Receipt:
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1100/`. Not run: the user's own
Ollama library, and any Orvlet Engine packaging (the Engine refuses `/api/create`).
