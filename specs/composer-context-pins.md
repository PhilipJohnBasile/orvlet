# Composer context pins

Pins keep one piece of context attached to every prompt of a project instead of mentioning it again
in each message. They are the Composer's answer to an editor's "pin this symbol / this problem / this
test log" action (ledger row 1169): the pinned thing stays in the prompt, and its bounds follow edits.

## What a pin is

A pin names a destination, never a snapshot:

- **symbol** — a workspace file, the declaration's name, and the kind and line range seen when it was
  pinned. The declaration is an AST boundary from a real Tree-sitter parse of the file's current text.
- **diagnostics** — the workspace's diagnostics, or one file's diagnostics.
- **test log** — a test command and its latest output.

Each pin carries its own id and the workspace remembers at most 12 pins
(`orvlet-context-pins:v1:<workspaceIdentity?.trim() || workspacePath>` in localStorage). A pin whose
path leaves the workspace, whose range is reversed, or whose stored output is not text is dropped on
read. Pinning the same destination twice keeps one chip.

## Creating and removing pins

- The file editor's **Pin symbol** button pins the innermost declaration that contains the cursor
  (a Tree-sitter parse in the window's shared syntax worker). With no grammar for the file type or no
  declaration under the cursor it shows a status message and pins nothing.
- The composer's **Pin diagnostics** action pins the workspace's diagnostics. It is reachable from
  the composer's **+** menu, and from the pin bar once at least one pin exists.
- The composer's **Pin test log** action pins the latest Test Explorer run; it is offered only while a
  run exists, and its title is the run's command.
- The pin bar itself appears only when at least one pin exists. With none, no floating pin actions
  sit above the composer; the **+** menu owns the first pin.
- Every chip has a remove button. Pins survive a reload, a workspace switch and a task switch of the
  same project.

## Re-resolution on every send

Pins never replace the user's message. For a message that is not a slash command and not a shell-only
message, the composer appends one section below the user's text:

```
---
Pinned context (re-resolved when this message was sent):

### <path>:<from>-<to> — <kind> <name>
```<the declaration's current text>```

### Test log — `<command>`
```<the latest output of that command>```
```

- A symbol pin is found again by name in the file's **current** text (an unsaved editor draft first,
  then the file on disk), closest to the line it was pinned at. Its heading shows the current 1-based
  line range, so an edit above the declaration updates the bounds. A declaration that disappeared is
  reported in the heading with its last known range, never silently dropped.
- A diagnostics pin contributes the `@diagnostics` reference (`@diagnostics:<path>` for one file), which
  the turn resolves through the normal `lsp_diagnostics` tool, with the tool's approvals, on that same
  turn — see `specs/composer-context-references.md`.
- A test-log pin uses the latest run of the same command when the Test Explorer knows one, otherwise
  the output stored with the pin.
- Each section is capped at 24,000 characters and the whole pinned context at 60,000; the declaration's
  own text is capped at 20,000. A shorter pin set is sent as-is, and a failed refresh is logged, never
  fatal to the send.
- A slash command, `/`-prefixed message, `!command` and `!!command` are sent exactly as typed: pins do
  not run for them.

Pins are context, not instructions: the composer never sends a pinned message on its own, never edits
the files it pins, and does not resolve a pin while the user types (only on send).

## Verification

`packages/ui/test/contextPins.test.ts`: validation, per-workspace keys, dedupe, storage caps, send-time
re-resolution (moved bounds, fresh test output, diagnostics references, gone declaration, size caps)
and a real Tree-sitter file that is edited between the two parses. The real-app proof is
`tests/fixtures/composer-context-pins-real-app.row1169.mjs`.
