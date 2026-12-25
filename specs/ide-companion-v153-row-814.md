# IDE companion diagnostics and diff handoff (v153, row 814)

This is a focused amendment to `specs/ide-companion.md`. It closes two VS Code companion gaps while retaining the existing `ideContextStore` as the single renderer owner. It does not claim JetBrains support; a JetBrains plugin and its native acceptance remain a separate open gate.

## Diagnostics from the editor

The companion reads diagnostics only for the active text document inside the same trusted local workspace folder already used for selection sharing. It never reads diagnostics from background, untitled, virtual or remote documents. Secret-file checks suppress both diagnostic messages and selection text for the active file. Diagnostics carry the relative active-file path once at the context level and, per record, severity (`error`, `warning`, `information`, or `hint`), 1-based line/column range, optional source/code and message. The bridge schema caps count and each string; the companion truncates deterministically and reports omitted diagnostics in the chip. Diagnostics changes for the active document schedule the existing debounced publish. A clear, workspace change, pause, deactivate, or bridge shutdown removes diagnostics with the rest of that source's context.

Diagnostics stay excluded from a task message until the user includes the IDE context chip. Ask Orvlet remains an explicit command and task start/send remain behind the existing confirmation sheets. Main validates the strict schema and re-applies path, symlink, hard-link and secret-file checks before forwarding diagnostic text. The sheet names the diagnostic count so the user can see what will accompany a message.

## Orvlet diffs in VS Code

The explicit **Review Orvlet task diff** command lists tasks belonging to the active local folder's Orvlet project. After the user chooses one task, the extension requests its bounded diff projection from the existing local bridge. Remote tasks, other-project tasks, denied or failed tool calls, secret paths, unsafe paths, empty patches, and truncated/oversized patches are reported or omitted with a visible reason. It opens only successful file-diff displays already recorded in that task's conversation; it does not execute Git commands, read arbitrary files, stage, apply, save or rewrite any patch. The companion opens the unified patch in a read-only VS Code `diff`-language document with the project-relative file path as its title.

The bridge request is read-only and task-scoped. Main relays it; the owning window resolves the local task through the existing conversation lease, and returns only a bounded validated projection. No task/session state is kept in Main or duplicated in the extension.

## JetBrains boundary

No JetBrains plugin/build project exists in this checkout. Do not describe the VS Code companion as JetBrains support. This amendment leaves the row Partial until an installable JetBrains plugin implements the same trusted-workspace context contract and task-scoped diff view, and its plugin build plus isolated real-editor acceptance pass.

## Verification boundary

Focused tests cover diagnostics normalization/caps, bridge validation and task/window routing, read-only diff projection, safe relative paths, and diff-document formatting. `@vscode/test-electron` is unavailable offline, so the VS Code extension glue remains typechecked but not run in an editor here. Real VS Code acceptance uses the disposable user/data/extension directories described in `specs/ide-companion.md`; it requires a root lease and is not implied by unit tests. JetBrains build/runtime acceptance remains unrun until a local SDK/build environment is available without downloading dependencies.
