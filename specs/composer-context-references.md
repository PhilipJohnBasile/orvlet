# Composer context references: `!command`, `!!command`, `@url`, `@diff`, `@git:<ref>`, symbols, diagnostics, MCP resources

The composer accepts a few shortcuts that bring context into a message without asking the model to
fetch it first. Everything runs in the task's agent through the **same tools and approvals** the
model would use; the composer never runs anything itself and nothing runs before the message is
sent.

## Syntax

Recognized in the message the user sends (not in text the runtime adds, not in slash command
templates):

| Reference | Where | What runs | Attached as |
| --- | --- | --- | --- |
| `!<command>` | first line of the message starts with `!` | `Bash` with the rest of that line as `command` | the command and its output |
| `!!<command>` | the whole message, one line | `Bash` with the rest of that line as `command` | nothing: shown to the user only (see Private shell messages) |
| `@https://…` or `@http://…` | anywhere, preceded by a space or the start of a line | `WebFetch` with that URL and a fixed "return the main content as Markdown" prompt | the fetched content |
| `@diff` | anywhere, as a whole word | `Bash` with `git --no-pager diff HEAD` | the working-tree diff (staged and unstaged, tracked files) |
| `@git:<ref>` | anywhere | `Bash` with `git --no-pager show --stat --format=fuller <ref>` | the commit summary: author, dates, message and changed files |
| `@diff:<ref>` | anywhere | `Bash` with `git --no-pager diff <ref>...HEAD` | the branch diff: what this branch changed since it left `<ref>` |
| `@symbols:<query>` | anywhere | `lsp_symbols` with `query` | the workspace symbols the language server finds for the name |
| `@diagnostics` | anywhere, as a whole word | `lsp_diagnostics` without a file | the errors and warnings running language servers reported for the workspace |
| `@diagnostics:<path>` | anywhere | `lsp_diagnostics` with `file_path` | that file's errors and warnings |
| `@rule:<name>` | anywhere | `Read` of the first existing rule file of that name (`specs/scoped-rules.md`) | the rule's text, whatever its activation mode |
| `@<server>:<uri>` or `[@…](mcp-resource://…)` | anywhere | `ReadMcpResource` | the resource contents (`specs/mcp-resources.md`) |

- `<ref>` must match `[A-Za-z0-9._/~^@{}-]{1,200}` and must not start with `-`; anything else is
  left as plain text. `@diff`, `@git:`, `@symbols:` and `@diagnostics` are reserved words: an MCP
  server named `git`, `diff`, `symbols` or `diagnostics` is mentioned through the composer's link form.
- A symbol query must match `[A-Za-z0-9_.$:-]{1,100}`; a diagnostics path must not start with `-`
  and is resolved by the tool like any other file argument (outside-project and secret-file rules
  apply). Symbols and diagnostics need a language server for the project (`specs/lsp.md`); without
  one the note "Not run: the lsp_symbols tool is not available in this task." is attached.
- Files, folders, skills, earlier tasks (threads) and subagents are mentioned through the `@` panel's
  other sections, as before; their links carry the path or name.
- A URL must parse as `http:` or `https:`; at most 3 URLs, 3 resources and 3 git references per
  message are fetched; the rest are left as text.
- The message text is sent unchanged, so the user's bubble shows exactly what was typed.

## Execution and approvals

- The runtime handles the references at turn start, after the user message is recorded and before
  the first model request, in message order (`injectComposerContextFromTurn`). Each one is a normal
  tool call through the task's tool executor: permission rules, the mode (plan mode refuses a
  command that changes files), hooks, the command sandbox, folder trust, the secret-file check and
  the approval panel all apply exactly as for a model call. Read-only git commands are therefore
  usually allowed without a prompt; `!` commands and web fetches ask unless a rule or mode allows
  them.
- A denied or failed call does not stop the turn: its note ("The command was not run: <reason>")
  is attached instead of output.
- Stopping the task while a reference waits for approval or runs cancels it and the turn.
- Output is attached once, as one model-only `composer_context` system reminder persisted as a
  synthetic model-only notice (the same mechanism as plugin references), so it survives resume and
  is sent again after compaction only if still in the kept history. Each item is capped at 30,000
  characters and all items together at 100,000; cut text is marked `[truncated]`.
- **Shell-only messages.** A message that is only `!<command>` on one line, without attachments
  (`isShellOnlyComposerMessage`), runs the command as above and then ends the turn without a model
  request: the user's bubble shows `!<command>`, the Bash row shows the command and its output (or
  the denial; persisted as an assistant message with `semantics.source: "composer_shell"`, hidden
  from the provider, whose only part is the completed or failed Bash tool part, so the row survives
  reload: `composer-shell-row.ts`), and the output joins the conversation as the `composer_context` reminder, whose
  header then says "The user ran this shell command themselves from the composer, through the
  normal approvals; no answer was requested. Its output is context for the user's next message; do
  not run it again unless asked." The next message the user sends is answered with that output in
  context. A `!` line followed by more lines keeps the earlier behavior (the command runs first,
  then the model answers the rest). Subagent and workflow prompts are never shell-only. The
  composer hint says which of the two applies: "Runs this shell command (asks for approval) and adds
  its output to the conversation. Add a line to ask about it." for a shell-only message.
- **Private shell messages (`!!`).** A message that is only `!!<command>` on one line, without
  attachments (`isPrivateShellComposerMessage`), runs the command exactly like a shell-only message
  (same Bash tool, approvals, sandbox and live row) but nothing of it is ever sent to a model: the
  runtime does not add the user's message or the output to the conversation history, persists the
  user's message with `semantics.source: "composer_shell_private"` and `providerVisibility:
  "hidden"`, attaches no `composer_context` reminder, starts no title generation and makes no model
  request. Session hydration (resume, fork, side chat) skips every message whose source is
  `composer_shell` or `composer_shell_private`, so neither the private command nor the carrier row of
  any shell-only command reaches a model after a reload (for `!`, the model keeps seeing the output
  through the `composer_context` reminder only, as above). The user still sees their `!!<command>`
  bubble and the Bash row with the output, and they survive reload. `!!` followed by more lines is
  not a command: the message is sent to the model as ordinary text, and the composer hint says so.
  The composer hint for `!!` reads "Runs this shell command (asks for approval) and shows the output
  only to you. Nothing is sent to the model."
  - **Every path that gives stored messages to a model skips them**, through one rule in
    `@orvlet/shared` (`packages/shared/src/private-composer-messages.ts`): `isPrivateComposerMessage`
    (provider-hidden messages whose source is `composer_shell` or `composer_shell_private`) and
    `modelVisibleMessages`, which removes them. A private command's Bash row is stored with source
    `composer_shell_private` too; a `!` row keeps `composer_shell`. In the runtime, stored messages
    become model input only through `readModelVisibleMessages` (`core/src/session-context/
    private-messages.ts`): session hydration (resume, fork, side chat, workflow actors seeded from a
    parent), `ReadSessionContext` (also when a workflow actor reads its parent), `@task:` references,
    turn briefs, the advisor's brief, the approval reviewer's transcript, the review loops
    (self-critique, advisor review, tool-call review) and the project memory extraction snapshot.
    Compaction already drops provider-hidden messages. A guard test
    (`core/test/model-visible-messages-guard.test.ts`) resolves with the TypeScript checker every
    access to a session store's `messages` member in the agent's packages (core, bootstrap,
    adapters, cli, tui, dynamic-workflow-runtime): a property access in any position (a call, a
    stored reference such as `const read = store.messages` or `readMessages: deps.sessionStore.messages`,
    a cast or awaited store), a bracket access on a store, a destructuring from a store (also typed,
    cast or awaited) and `Reflect.get` on a store. It fails unless the file is listed: either as a
    filtering reader, which must contain the filter, or with the reason its result is not model
    input and stays with the owner.
    Cohesive module splits retain this distinction at the actual read sites. Shared-context input
    and a user-selected retry prompt pass the existing model-visible predicate before contributing
    content; checkpoint IDs, timing, digest-only signing checks and marked local projections stay
    with their existing owners. The guard lists each reader's purpose and rejects stale entries.
    Outside the runtime: the `/fresh`, `/handoff` and `/worktree` summary digest
    (`buildTaskContinuationDigest`) and the Host's task search index (`taskSearchableText.ts`, whose
    snippets `SearchSessions` shows to models) use `modelVisibleMessages`; the projection marks a
    private command's turn `privateShell: true` on every row (the user row, its Bash row and any other
    row, decided by `isPrivateShellCommandText`, the same rule the runtime applies, so a row window
    that starts inside the turn is still marked), and the next-prompt suggestion skips such rows.
  - **Title.** A session whose first message is a private command is titled "Shell command", never
    by the command text, so the title (shown to models by `SearchSessions` and session reads) never
    carries it, and the Host's task search index never contains private text. Search text indexed
    before this rule is cleared by tasks-database migration `0013_task_search_without_private_shell`
    (plain text with a `!!` line, and all encrypted search text, which SQL cannot inspect); each
    task is indexed again without private rows the next time the Host syncs it. In encrypted mode
    the storage guard (migrations 0010/0011) rejects updates of rows that are not sealed in the
    current format (plaintext rows of an interrupted encryption, `orvenc1:` rows); the migration sets
    the guard's `mode` setting aside for its two clearing statements and puts it back unchanged in
    the same transaction, so it never writes plaintext and never blocks the index from opening.
  - **Sharing.** Private rows are shown only where the task is shown to its owner (the task's own
    view, the owner's paired remote-control device, Quick Entry, local replay and the walkthrough;
    Quick Entry is an Orvlet panel on the Mac itself, `specs/desktop-windows.md`). Every path
    that takes a task to other people or other apps leaves out every row of a private turn
    (`withoutPrivateShellRows`: rows marked `privateShell`, and every row of a turn whose user row is
    marked): Copy as Markdown and Export…, publishing and `/share`, task bundles, `/collab` guests,
    and every consumer of the remote task projection (`projectRemoteTaskDetail`): the MCP bridge
    (`read_transcript` for Claude Desktop, Cursor and other MCP clients), messaging channels
    (Telegram, Slack). The projection leaves private turns out by default; only the owner's views
    (`RemoteControlHost.tsx`, `QuickEntryConversationHost.tsx`) pass `includePrivateShell: true`. A
    pending approval of a private command is shown to the others only as "A private command waits
    for approval on the Mac" (`private: true`), with a placeholder id instead of the real one;
    messaging channels issue no reply code for it, and `decideRemoteAction` refuses to answer any
    request anchored on a private row unless the owner's paired device asks (`includePrivateShell`),
    so no chat member can approve a private command. An ACP client's transcript replay
    (`loadSessionTranscriptFromStore`) leaves out private rows too. A UI guard test resolves imports
    of the projection module by symbol, refuses aliasing it, a namespace import or a dynamic import,
    lists every user of `projectRemoteTaskDetail` and `decideRemoteAction`, and allows the name
    `includePrivateShell` (in any form: a property, a shorthand, an options object to spread) only
    in the owner's views.
  - **Hooks and plugin references.** A private message is not a prompt for a model, so
    `UserPromptSubmit` hooks do not run for it (nor does the session mailbox they deliver, which
    waits for the next real prompt); its Bash call still passes `PreToolUse` hooks, permission
    rules and approvals like any Bash call. Plugin references (`@plugin…`) and referenced-session
    reminders in a private message are not resolved.
  - **Approval reviewer.** The approval reviewer (`specs/approval-reviewer.md`) is never asked
    about a private command; its approval always waits for the user.
  - **External agents.** A task carried out by an external agent (`specs/external-agents.md`)
    never forwards a private message: it replies locally "Private shell commands (!!) are not
    available in a task run by an external agent. Nothing was sent." and runs nothing.
- The composer's `@` panel has a **Context** section: **Working tree diff** (`@diff`), **Commit…**
  (`@git:HEAD`, editable to another ref), **Branch diff…** (`@diff:main`, editable), **Diagnostics**
  (`@diagnostics`), **Symbols…** (`@symbols:` followed by the name) and the task's MCP resources; `!` at the start shows the hint "Runs this shell command
  first (asks for approval)". These are conveniences; typing the syntax works the same.

## Verification

- `apps/orvlet-cli/packages/core/test/composer-context-references.test.ts`: parsing (first-line
  `!`, URLs, `@diff`, `@diff:<ref>`, git refs with rejected shapes, symbols, diagnostics, resources,
  caps), the symbols and diagnostics calls going to the language server tools, execution through the
  executor with denial notes, per-item and total caps, and no expansion of model-only input.
- `packages/ui/test/composerContextMentions.test.ts` (run from `packages/ui`): the `@` panel's
  context items and resource markdown, message-bubble parsing of `@diff` and resource links, and
  the `!` hint detection (including shell-only messages).
- `apps/orvlet-cli/packages/bootstrap/test/composer-shell-only-acp.test.ts`: end to end through the
  ACP server with a scripted model: a `!command` message asks, runs, shows its output and makes no
  model request; the next message's request carries the output.
- `apps/orvlet-cli/packages/core/test/composer-context-references.test.ts` also covers `!!`
  parsing (private only as a whole one-line message) and the private context rule.
- `apps/orvlet-cli/packages/bootstrap/test/v4-composer-private-shell.test.ts`: through the real
  protocol agent with a scripted model: `!!command` asks, runs and shows its output with no model
  request; the next message's model request contains neither the command nor its output, also
  after the conversation is hydrated again from storage (a fork), while a `!command` output is
  still carried; a `UserPromptSubmit` hook does not run for the private message but does for
  the next prompt (and its context reaches that prompt's request); another task's
  `ReadSessionContext` and `task://` read of that task return its transcript without the command
  or its output; no request of any kind (turns, titles, side requests) carries them; the task's
  title is "Shell command".
- `apps/orvlet-cli/packages/core/test/private-composer-messages.test.ts`: the predicate, the
  session context material for both strategies, and the approval reviewer returning without a
  model call during a private command. Turn briefs use the same predicate on their message lists.
- `apps/orvlet-cli/packages/core/test/model-visible-messages-guard.test.ts`: no runtime file reads
  the session store's messages without the accessor unless listed with its reason; the reviewers
  and the advisor use the accessor; the accessor drops private rows and reads a failure as none.
- `apps/orvlet-cli/packages/bootstrap/test/v4-task-routing.test.ts` ("a private !! command never
  reaches the self-critique, advisor or tool-call review"): a task whose first message is a private
  command runs all three reviews; no review or turn request carries the command or its output.
- `v4-composer-private-shell.test.ts` also checks that the `!!` user row is marked `privateShell`
  and a `!` row is not.
- `packages/ui/test/privateShellSharingPaths.test.tsx`: the remote projection leaves private turns
  out (also a window that starts at the Bash row, and a pending approval of the private command) and
  the owner's opt-in keeps them; every caller of the projection is known and only remote control
  opts in; the MCP bridge's `read_transcript` answer and a messaging channel's published task carry
  no private turn. `apps/orvlet-cli/packages/bootstrap/test/session-transcript-private.test.ts`: an
  ACP replay has no private row. `packages/services/test/taskSearchPrivateMigration.test.ts`:
  migration 0013 clears text indexed with a private line and keeps other text, and in encrypted mode
  with plaintext rows of an interrupted encryption or leftover `orvenc1:` rows it runs, the index
  opens, the guard is back and still rejects plaintext writes. The same UI test file checks that a
  private approval has a placeholder id and that neither a guessed real id nor a chat answer can
  approve it while the owner's device can; `tests/messaging-channels-private-approval.test.ts`: a
  private approval gets no reply code in a chat, an ordinary one does. The agent guard's own test
  shows the checker finding a direct call, a stored reference, a reference in an object, awaited,
  cast and typed destructuring, `Reflect.get` and a bracket access.
- `packages/ui/test/privateShellModelPaths.test.ts`: the continuation digest, the next-prompt
  request, Markdown/HTML/JSON export, task bundles and the `/collab` guest view leave out the
  private turn. `packages/services/test/taskSearchableTextPrivate.test.ts`: the Host's search index
  text leaves out private rows.
- `apps/orvlet-cli/packages/bootstrap/test/external-agent-app.test.ts`: in a task run by a fake
  ACP agent, `!!command` gets the local refusal and the agent's message log never sees it.
- Real app: `!ls` asks for approval and the model answers from the listing; `@diff` in a changed
  repository attaches the diff without a prompt.

## While a turn is running (ledger row 1852, extends row 869)

In the terminal UI a one-line `!<command>` typed while a turn is running no longer waits in the input queue: it runs at
once, alongside the turn, through the same executor, permission rules, mode, hooks, sandbox and approval panel as a
model call (`runShellCommandDuringTurn` in `core/src/runtime/methods/concurrent-shell.ts`, reached by the TUI's
`runShellDuringTurn` option). The running turn is not interrupted or cancelled; the Bash row appears from the tool's events as for
any command. The output joins the conversation as a model-only `composer_context` reminder whose header says the user
ran the command themselves while the model was working: it is added to the turn's next provider request, after the
current tool batch (`drainInlineGuideForNextRequest`), or, when the turn has no tool boundary left, to the start of
the next turn. It is persisted like other composer context and is capped as above. `!!<command>` (private) and
multi-line messages keep their queue behaviour, and subagents do not take it. If the turn ends before the command is
submitted the message is sent normally; a refusal (empty or multi-line command, no Bash tool, too many outputs waiting)
leaves the draft in the composer and says why. Tests: `bootstrap/test/shell-during-turn.row1852.test.ts` (real app,
scripted model: the second request carries the output, the turn completes, or the next turn carries it),
`tui/test/tui-shell-during-turn.row1852.test.tsx`.
