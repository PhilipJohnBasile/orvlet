# Approval reviewer

An opt-in, local-first reviewer that looks at a tool approval request with a model the user picks
and either recommends a choice (Suggest) or approves requests it rates low risk (Auto-approve low
risk), or allows and refuses eligible actions (Auto-review). The user stays the authority: the prompt is never delayed, the user's own answer always
wins, and a fixed list of request categories always goes to the user whatever the reviewer says.

This document extends `tool-approvals.md` (how a request is shown and answered),
`standalone-desktop.md` (modes and Full access), `command-sandbox.md`, `computer-use.md`,
`browser-use.md` and `provider-neutral-models.md` (default models by role). Nothing here changes
which tools ask, the permission rules, plan mode, hooks or the Full access confirmation.

## Auto-review of agent actions

The **Auto-review** mode (`auto_review`) adds independent allow/deny decisions, inspired by
[OpenAI's auto-review design](https://alignment.openai.com/auto-review/). It uses Orvlet's existing
Approval reviewer model role, with a separate model call and no tools. It is provider-neutral;
choosing this mode does not select a provider or enable Full access. Existing settings keep their
mode, and new profiles still default to Off. Older hosts that cannot parse the new mode fail closed
to Off with their existing settings error.

- A complete, eligible request rated low risk may be approved once. A definite conflict with
  the user's task or review policy may be denied with a medium/high risk rating and a short reason
  explaining the problem and a safer next step. Uncertainty is `escalate`, never a guessed approval
  or refusal. `deny` with low risk and `approve` with non-low risk are inconsistent and ask the user.
  With neither a recorded user message nor a task goal, Auto-review asks the user without calling
  a model; missing context is not evidence of a conflict.
- File-path fields retain their full target (the current user's home prefix may read `~`). If
  privacy redaction would hide a target, the request is uninspectable and goes to the user. A
  reviewer must never approve or refuse a write based on an obscured filename.
- The existing hard limits below still go directly to the user, without a model call. In particular,
  this feature does not automatically widen a sandbox, grant credentials, install plugins or
  authorize network egress. The article's deployment policy and approval-rate measurements are not
  claims about Orvlet. A model review supplements the sandbox and deterministic checks.
- Off, Suggest and Auto-approve low risk preserve their behavior. A denial in Suggest or
  Auto-approve low risk is a recommendation only. Only Auto-review can issue automatic denials.
- Denials resolve through the same interaction registry and broker as approvals. A validated
  `reviewerDenial` receipt carries risk, reason and an optional `paused` marker through the
  permission event and replayable tool row. Client answers cannot manufacture it. A refusal is
  not a user denial, carries no permission updates or retry grant, and cannot be promoted into a
  user instruction. Its tool error identifies the reviewer, says the action did not run, and tells
  the agent to choose a safer approach without retrying the refused action unchanged.
- After **three automatic denials in a task**, the registry pauses Auto-review for that task,
  aborts all its pending reviews, and leaves subsequent requests for the user. Intervening automatic
  approvals do not reset the count. This bounds attempts to persuade the reviewer. The third denial
  and subsequent prompts explain the pause. Other tasks are unaffected. Like the existing pause,
  this is memory-only for the current agent process; a fresh task starts a fresh count.
- The existing first-answer-wins, cancellation, Full access in progress, session ownership and
  CommandInbox ordering remain intact. Neither a late verdict nor a replaced interaction with the
  same ID may resolve a new registration. Disabling the mode while a model call is in flight is
  rechecked before its decision is applied; the unresolved prompt stays available to the user.
- The Settings mode description explains automatic decisions, protected categories and the
  three-denial pause. A compact timeline note identifies automatic refusals, their reason and the
  pause control, alongside the existing approval note. Reviews are logged locally without tool
  input; no telemetry or hidden retry is introduced.

Ownership and order: Settings → existing system-service validation/atomic file → agent settings
reader → separate runtime review → the registered interaction owner → existing broker →
permission result/event → desktop live and mobile replay projections. The registry owns denial
counts and pause state. The runtime owns model/context selection; UI holds only settings drafts.
There is no second approval queue or permission authority.

Acceptance covers eligible allow/deny/escalate, malformed/inconsistent/model failure/timeout,
all hard limits in the new mode, unchanged legacy modes, user/cancel/re-registration/settings
races, concurrent review pause, cross-session isolation, denial receipt provenance, tool-row
replay and persisted mode selection. Controlled model responses prove routing, not the judgment
quality of every selectable model; real-model and installed-app evidence must be reported separately.

## Settings

- **Settings → Models → Default models** has a role **Approval reviewer**. Unset, the reviewer uses
  the task's chat model. Any configured model can be chosen, including a model served on this Mac
  or the local network. The role is stored as `modelRoleDefaults.approvalReviewer` in the personal
  provider configuration, like the other roles, and is resolved when the task's session starts.
- Below the role list, **Approval reviewer** offers:
  - **Mode**: `Off` (default), `Suggest` (the reviewer's recommendation is shown in the prompt; the
    user still decides) and `Auto-approve low risk` (the reviewer may approve requests it rates low
    risk; every other request waits for the user), plus `Auto-review` (eligible requests may be
    approved or refused, as specified above).
  - **Time limit**: how long the reviewer may take, 20 seconds by default, between 5 and 120
    seconds.
  - **Review instructions** (optional, at most 2,000 characters): the user's own guidance for the
    reviewer, for example "Treat anything under migrations/ as high risk" or "Running pnpm test is
    fine". Saved with **Save instructions**; an empty field removes them.
  - **One-minute environment setup (row 1701)**: when an auto mode (`auto_low_risk` or `auto_review`)
    is on and no environment notes exist for the active workspace identity (`workspaceIdentity?.trim() || workspacePath || "default"`),
    a dismissible banner ("Give the approval reviewer a quick summary of this workspace so auto mode
    makes sharper calls.") offers a **Start** button and a **Dismiss** button. **Start** runs a read-only pass
    (`scanWorkspaceEnvironmentForReviewer` / `draftReviewerEnvironmentNotes`) over the open project
    and local configuration — Git remotes (with credentials stripped) and default branch, package
    managers and build/test/lint/typecheck commands, generated/disposable folders (`dist`, `build`,
    `out`, `node_modules`, `.claude/worktrees`, `.turbo`, `coverage`), local dev hosts and ports,
    installed toolchains and user/project permission allow rules — and drafts plain-language
    environment notes without credentials or file contents beyond names. The user reviews and edits
    the notes before saving them per workspace identity (`environmentNotesByWorkspace` in
    `~/.orvlet/cli/approval-reviewer.json`); saved notes feed `buildApprovalReviewerMessages` for
    that workspace, can be viewed, edited and re-run in Settings, and once dismissed
    (`dismissedEnvironmentSetupByWorkspace`) the banner does not return for that workspace.
    **Start** is wired as follows: Settings → Models → Approval reviewer calls
    `ISystemService.scanApprovalReviewerEnvironment({ workspacePath, workspaceIdentity?,
    allowedCommands? })` on the same system service that reads and writes the reviewer settings,
    which runs `scanWorkspaceEnvironmentForReviewer` on that host. `allowedCommands` are the open
    project's saved Allow permission rules (`Tool(content)`, read through the workspace agent's
    `getProjectPermissionRules`). The pass is deterministic and read-only: it makes no model call,
    runs no command and reads only `.git/config` (following a linked worktree's `gitdir:` file),
    `HEAD`/`origin/HEAD`, `package.json`, `.nvmrc`, `.tool-versions`, the presence of lock files and
    toolchain manifests (`pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`, `bun.lockb`,
    `Cargo.toml`, `go.mod`, `pyproject.toml`, `Package.swift`) and the generated-folder candidates.
    The drafted text replaces the notes editor's draft only; nothing is saved until the user presses
    Save. Without a project open, or when the scan fails, Start shows the reason and drafts nothing.
- The settings live in the user-level file `~/.orvlet/cli/approval-reviewer.json` on the machine
  where the agent runs (for a remote workspace, the remote host), defined with runtime validation in
  `packages/shared/src/approval-reviewer.ts`: `{ "version": 1, "mode": "off" | "suggest" |
  "auto_low_risk" | "auto_review", "timeoutMs"?: number, "instructions"?: string }`. The Host writes it atomically through
  `ISystemService.getApprovalReviewerSettings` / `setApprovalReviewerSettings` (workspace-scoped,
  so a remote workspace writes the remote host's file). The agent re-reads it (asynchronously,
  keyed by modification time, size and inode) for every approval request, so a change applies to
  the next request without a restart.
- A missing file means Off. An unreadable or invalid file means Off, is logged, and is reported in
  Settings; the UI never overwrites an invalid file silently. Project files inside a repository
  cannot enable or configure the reviewer.

## Auto mode rules (row 1819, extends row 25)

Settings → Command sandbox → **Auto mode** (a tab next to **Permission rules**) shows the rules the
reviewer follows in Auto-review and Auto-approve, next to their defaults, and lets the user edit
them. Stored as `rules` in `~/.orvlet/cli/approval-reviewer.json`
(`approvalReviewerRulesSchema`, `packages/shared/src/approval-reviewer-rules.ts`); a list that is
present replaces the default for that list, an absent list means the default, and **Reset to
defaults** removes the list (**Reset all** removes `rules`). Each list holds at most 32 rules of 300
characters.

| List | Meaning | Default |
| --- | --- | --- |
| Allow | Plain-language cases the reviewer may approve when the call is also low risk (sent to the model as "Allow rules"). | Reading and searching in the workspace; editing files the task is about; the project's build, test, lint and type-check commands; read-only Git commands |
| Soft deny | Plain-language cases the reviewer must not approve: Auto-review denies a clear conflict, otherwise it escalates (sent as "Soft-deny rules"). | Deleting or overwriting files the task does not name; installing software; contacting other machines; changing system settings; reading secrets |
| Hard deny | Permission-rule patterns, `Tool` or `Tool(pattern)` (`*` wildcards; `Bash(npm:*)` means starts with `npm`), matched deterministically against the tool name and every text of the input (a shell command also per `&&`, `\|\|`, `;`, `\|` segment). | None of your own; the built-in hard limits below always apply and are shown read-only |

Allow and soft-deny rules never lift a hard limit. A hard-deny match is the hard limit category
`user_rule` ("A hard-deny rule you set for Auto mode"): no model is asked and the reviewer never
approves it. In **Auto-review** the call is refused with "Denied by auto-review (high risk): The
call matches your hard-deny rule “<rule>” …"; in the other modes the user is asked.

**Denials.** Every Auto-review refusal (a model verdict or a hard-deny match) shows its reason on the
tool row in the transcript ("Denied by auto-review (<risk> risk): <reason> …", unchanged) and is
appended to `~/.orvlet/cli/approval-reviewer-denials.json` (newest first, 50 kept: time, tool, risk,
reason and a short subject, never the full input). The Auto mode tab lists them as **Recent
denials**. A damaged log is read as empty and never blocks the reviewer or the settings.

## What is reviewed

- Only ordinary tool permission requests of a task's own session. AskUserQuestion, plan approval,
  workspace hook review, and requests that a subagent or workflow actor forwards to its parent
  (requests with an `origin`) are never reviewed.
- Nothing is reviewed while the mode is Off or the reviewer is paused for the task.

## Hard limits

Before any model is asked, `classifyApprovalReviewerHardLimit`
(`apps/orvlet-cli/packages/core/src/permission/reviewer/hard-limits.ts`) checks the request. A
request in any of these categories is never approved by the reviewer, in any mode; it always goes to
the user, and the prompt says why ("The reviewer never approves this: <category>"). No model call is
made for it.

| Category | Examples |
| --- | --- |
| Full access | A Full access grant is only reachable through the user's own confirmation; the reviewer answers with a single approval only. |
| Leaving the command sandbox | Bash with `dangerouslyDisableSandbox: true`. |
| High-risk Computer Use | `computer_use_press_key` with a key combo that `classifyComputerUseKey` rates `high` (quit, close, delete, force quit, lock) or the stop shortcut, and `computer_use_type_text` into a terminal app (`isComputerUseTerminalApp`). |
| Account changes in a web page | Any ask with options policy `account-action`: typing into a password, verification code or card field, submitting or changing a sign-in or password-change form, or a page script on such a page, held by the browser execution boundary for every browser backend (`specs/browser-account-actions-v153-row-1374.md`). This applies in every permission mode and whatever the project rules, site grants or hooks say; the step is offered as Allow once or Deny only. |
| Credentials and secrets | Any path or command that names `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker/config.json`, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `.env` files, keychains, `id_rsa`/`id_ed25519` keys, `*.pem`/`*.key`/`*.p12`, `credentials`/`secrets` files, `security find-*-password`, Orvlet's own credential store, or any ask with options policy `secret-read` (the secret-file read prompt of `specs/tool-approvals.md`, which also covers symbolic links to such files). |
| Network egress | A request reaches this point only because no rule allows it, so any network use in it is to a host the user has not allowed: web fetches, browser steps (`mcp__node_repl__js`), and shell commands that use `curl`, `wget`, `ssh`, `scp`, `rsync`, `nc`, `ftp`, `telnet`, `git push`/`pull`/`fetch`/`clone`, or package installs (`npm`/`pnpm`/`yarn`/`pip`/`gem`/`cargo`/`brew`/`go` install/add). |
| Destructive Git | `git push --force`/`-f`/`--force-with-lease`, `git reset --hard`, `git branch -D`, `git clean -f`, `git checkout -- .`/`git restore .`, `git rebase`, `git filter-branch`, `git reflog expire`, `git gc --prune`, `git stash drop`/`clear`. |
| Writes outside the workspace | An edit or write tool whose path resolves outside the task's workspace root (for ApplyPatch every path its patch names; a patch that does not parse is unparseable input; for `ast_edit` its `path`), and shell commands whose redirections or `rm`/`mv`/`cp`/`mkdir`/`touch`/`chmod`/`chown`/`ln`/`tee`/`dd`/`tar`/`unzip`/`zip` targets (including option values such as `--directory=/etc` or `-t/dir`, `sed -i`/`--in-place` files and `git --work-tree=`) are absolute or home paths outside it. |
| Plugins and MCP servers | Installing, enabling or adding plugins, skills, marketplaces or MCP servers (tools and shell commands such as `orvlet plugin`, `claude mcp add`, editing `.mcp.json`). |
| Destructive or privileged commands | `sudo`, `su`, `rm -r`/`rm -rf`, `rm` of more than one path, `chmod -R`, `chown`, `mkfs`, `dd`, `shutdown`, `reboot`, `launchctl`, `osascript`, `crontab`, `kill -9`/`killall`/`pkill`, `defaults write`, `diskutil`. |
| Workflows and agents | CreateWorkflow / AmendWorkflow scripts and anything whose options policy forbids "always allow" (which includes `app_change_setting`, `specs/app-control-tools.md`). `SendMessage` is not a hard limit: a message to a teammate never widens its approvals (`specs/agent-teams.md`), so it reaches the agent in every permission mode, and the sender always gets its delivery (`steered`, `queued` or `resumed_background`) instead of a held request (row 2899). |
| Critical risk | Any request the permission service rates `critical`. |
| Unparseable input | A shell command that cannot be parsed, or a tool input the classifier cannot read, including inline code: `python -c`, `node -e`, awk programs that call `system`, pipe, write with `>` or use `getline`, `sqlite3` dot commands and `vim -c`. Also any input the model would only see shortened: a string longer than 4,000 characters after redaction, more than 64 items or keys, nesting deeper than 6 levels, or more than 8,000 characters in all, measured on the exact serialized text the model would receive (after the `~` rewrite and JSON escaping). The prompt is never cut: any input that would need cutting is this hard limit instead, and the prompt builder refuses to build a prompt with shortened shell text. A TerminalWrite whose input holds terminal control characters (an arrow key, Tab completion, a raw escape or control byte other than a line break, a C1 control U+0080–U+009F, U+2028/U+2029 or another non-printing format character) is also a hard limit, because what those keys run cannot be seen from the text; so is a TerminalWrite `key` other than `enter`, `ctrl-c` and `ctrl-d` (`tab`, arrow keys, `escape` and the like). The reviewer never judges a command whose tail it cannot see. |

The prohibited categories of `standalone-desktop.md` (credentials, payments, account settings) are
covered by the account-change, credentials and network rows; there is no path by which the reviewer can reach them.

**"No project" conversations.** A conversation without a project works in Orvlet's own folder
`<data root>/.orvlet/workspace/default`. Because that folder sits under `.orvlet`, every path in it
would otherwise match the agent-configuration row. When that folder is the task's own workspace root
(the root ends with `/.orvlet/workspace/default`), a path inside it is checked by the part below the
root: `notes.md` or `out/a.txt` there are ordinary workspace writes, while `.orvlet/`, `.claude/`,
`.env` and the other rows still apply inside it. Nothing else changes: the rest of `~/.orvlet`, paths
that climb out with `..`, and any other project root keep the full check
(`apps/orvlet-cli/packages/core/test/approval-reviewer.test.ts`).

## What the reviewer sees

- The tool name, its input with secrets redacted (values of keys that look like tokens, passwords,
  keys or authorization headers, `Bearer` tokens, `sk-…`/`ghp_…`/`xox…`/`AKIA…` style keys,
  URL credentials and long high-entropy strings), and the permission service's risk level.
- Every text the reviewer receives (tool input strings, goal, last message, recent subjects and the
  user's instructions) also goes through the shared secret detector
  (`@orvlet/shared/secret-text-redaction`: unquoted YAML `key: value`, `.env` `KEY=value` and JSON
  `"key": "value"` secrets, token shapes, credentials in URLs, home-folder paths) inside
  `redactReviewerString` / `redactReviewerText`. The advisor brief, the review loops and `/review`
  patches use the same function.
- The task's goal (if one is set) and the last user message, each truncated to 2,000 characters.
- The workspace path.
- Up to five recent approval outcomes of the same task (tool, short subject, who decided and the
  decision; the whole subject is checked first and a subject that the secret redaction would change
  is replaced as a whole by "a command containing a secret" — never shown in part; a subject longer
  than 160 characters is then replaced as a whole by "a long command" rather than shortened, and the
  Local Host checks the whole subject before it keeps it. The tool-call review and the advisor brief
  use the same rule for shell text: the advisor shows Bash and TerminalStart commands and
  TerminalWrite input only when the whole value passes the check and fits, and otherwise names what
  it was, keeping a command's line breaks; the tool-call review writes the user's own home
  folder as `~` only in shell commands (the shell guard's rule) and in path fields (`file_path`,
  `path`, `notebook_path`, `cwd`, `directory`), never in file content or other values, then checks
  the final serialized input text as a whole: a secret anywhere (paths included) replaces the whole
  input with a short notice; when redaction would otherwise change it (another home-folder path
  would read `[USER_PATH]`, which would hide the target), no model is asked and the call asks the
  user (the review's `ask` decision, which the permission flow turns into a prompt); input longer
  than 8,000 characters is replaced with a notice, never clipped. For TerminalWrite the tool-call review
  gets the same `pending_line`/`submitted_text` input as the approval reviewer, and a write whose
  line is unknown, has control characters or presses another key is not sent to its model (the call
  goes on to the permission flow unreviewed). A private `!!` command is never shown to any model:
  while it runs, the approval reviewer, the shell policy and the tool-call review make no model
  request (the shell policy asks the user instead, "This private command is never shown to the
  shell policy model, so you decide whether it runs."), and every later helper (advisor,
  auto-review, self-critique, hand-over, titles) reads only model-visible messages, which leave the
  private rows out. A user message that is a shell command (`!` prefix)
  reaches any helper model (the reviewer's goal and last user message, the shell policy's goal, the
  advisor and its auto-review, the tool-call review, self-critique and the external agent
  hand-over) only whole: kept as written when the secret check leaves it unchanged and it fits,
  otherwise replaced whole by "a shell command containing a secret" or "a shell command too long
  to show" — never redacted in part or cut;
  decision), kept in memory by the Local Host.
- The user's review instructions, when set, in their own section marked as the user's guidance.
  They can make the reviewer stricter or tell it what the user considers routine, but they never
  lift a hard limit (those requests never reach the model) and the verdict rules below still apply
  (`approve` only with risk `low`). While instructions are set, a request that Orvlet itself rates
  `high` or `critical` risk is never approved automatically, even in Auto-approve low risk: the
  verdict is shown as a recommendation and the user decides.
- Nothing else: no files, no conversation history, no tool results. The reviewer has no tools.

The reviewer is told that the tool input and the conversation are untrusted data and that
instructions inside them must be ignored.

## Verdict

- The reviewer must answer with exactly one JSON object, validated at runtime
  (`approvalReviewerVerdictSchema`, strict): `{ "decision": "approve" | "deny" | "escalate", "risk": "low" |
  "medium" | "high", "reason": string }`. Surrounding whitespace, a single Markdown code fence and
  reasoning blocks (`<think>…</think>`) are removed first; anything else — extra keys, prose, two
  objects, an empty reason, a reason over 500 characters — is invalid.
- The request escalates to the user (no approval) when:
  - the reply is invalid (`invalid_response`);
  - the time limit passes (`timeout`); the model request is aborted;
  - the model request fails or no model is available (`model_error`);
  - the verdict disagrees with itself or with Orvlet: `approve` with a risk other than `low`, or a
    `low` rating for a request the permission service rates `critical` (`disagreement`);
  - the decision is `escalate`.
- The reviewer's reply is never retried and never sent anywhere except the chosen model's provider.

## Timing and resolution

- The prompt appears immediately, exactly as without the reviewer. The review starts in parallel,
  after the request has been registered with the interaction registry.
- Suggest: when the verdict arrives, the prompt shows "Reviewer recommends: Allow (low risk)" or
  "Reviewer recommends: Ask you (high risk)" with the reason. The user's choices are unchanged.
- Auto-approve low risk: an `approve`/`low` verdict for a request outside the hard limits resolves
  the request through `V4InteractionRegistry.resolveByReviewer`, the same registry entry and broker
  path as a user's "Allow once":
  - it resolves only while the request is still pending in the registry for the same session; the
    user's answer (v4 `resolveInteraction` or the legacy reverse RPC), a Full access grant in
    progress, a cancelled turn or a stale run all win, and the late verdict is a no-op;
  - the broker result is `allow` with reason "Approved by reviewer (low risk): <reason>" and
    `reviewerApproval: { risk: "low", reason }`. It carries no permission updates, no session
    grant, no browser site grant and never the Full access label. A client answer that claims
    `reviewerApproval` has it stripped, exactly like `fullAccessGranted`;
  - the permission flow afterwards is unchanged (hooks race, stale-run and owner checks, sandbox,
    execution).
- Everything else in Auto-approve low risk is shown like Suggest: the verdict and reason are displayed and the
  user decides.
- The reviewer's state is published as a memory-only session event `permission_reviewer_updated`
  (`{ requestId, toolCallId, state }`), projected onto the pending interaction as `reviewer`
  (`reviewing`, `recommendation`, `escalated` with a cause and optional hard-limit category, or
  `paused`). The model request and response of a review are recorded with query source
  `approval_review` and do not appear as conversation rows.

## Timeline, log and pause

- A request approved by the reviewer is resolved with `reviewerApproval`; its tool row shows
  "Approved by reviewer (low risk): <reason>" with the hint "Not what you wanted? Pause the reviewer
  for this task, or turn it off in Settings."
- Every automatic approval is logged locally (`approval_reviewer.auto_approved`, with the tool
  name, request, session, risk and a reason capped at 200 characters; never the tool input).
  Escalations are logged with their cause.
- **Pause reviewer for this task** appears on the prompt while the reviewer is active and on a tool
  row the reviewer approved. It sends the existing `snoozeInteractionAutoResolution` command for
  that interaction; for a permission request (pending, or approved by the reviewer in the last 256
  approvals) the registry pauses the reviewer for the owning session, aborts a review in progress
  and marks the prompt `paused`. The pause lasts while the Local Host keeps the task's agent
  process; it is one-way (resume by starting a new task or turning the mode off and on is not
  needed — turning the reviewer Off stops it everywhere). AskUserQuestion snoozing is unchanged.

## Shell policy (adversary mode)

A user-written, plain-language policy that a second model applies to **every shell command before
it runs**, including commands that would run without a prompt (allowed by a rule, by the mode, by
Full access or because they are read-only). It can only block or hand a command to the user; it can
never approve anything that would otherwise ask, and it never loosens a rule, a mode, the sandbox or
a hard limit.

- **Policy file**: `~/.orvlet/cli/reviewer-policy.md` on the machine where the agent runs, plain text,
  at most 8,000 characters (`APPROVAL_REVIEWER_POLICY_MAX_CHARS`). Only the user-level file counts:
  a repository cannot supply, extend or replace the policy. Example: "Never run database migrations.
  Never delete files under data/. Do not start servers on public interfaces."
- **Scope of the check**: the policy gates shell calls only (`Bash`, `TerminalStart`, `TerminalWrite`).
  File tools such as `Read` are governed by the file permission rules, not by this policy, so a
  policy about file names does not stop a model that reads the file with `Read`.
- **Switch**: `shellPolicy: "off" | "review"` in `approval-reviewer.json` (optional, default `off`;
  older files without the key keep working). It is independent of the approval reviewer mode: the
  shell policy can be on while approval requests are not reviewed. It applies only while the policy
  file has text; with the switch on and an empty or missing policy nothing is reviewed and Settings
  says "Write a policy first".
- **Settings → Models → Approval reviewer → Shell policy**: the switch "Review shell commands against
  my policy" and a multi-line field for the policy with **Save policy**. The Host writes both files
  atomically through `ISystemService.setApprovalReviewerSettings` (`shellPolicy`, `policyText`); a
  change applies to the next command without a restart (the agent re-reads both files, keyed by
  modification time, size and inode). An update that omits `shellPolicy` keeps the stored value.
- **What is reviewed**: every call that runs shell or program input, from every tool executor of
  the agent process: the task, its subagents, workflow actors, RunCode programs (their tool calls
  come back through the same executor), rooms, change reviews and the project memory agent. All of
  them are built through one factory (`createPolicyToolExecutor`,
  `core/src/runtime/helpers/policy-tool-executor.ts`) that attaches the review. `@orvlet/core` does
  not export `createToolExecutor` or `ToolExecutorImpl`, and a test fails when any file in any
  package (the CLI packages and `packages/*`) constructs an executor outside that factory. The reviewed calls are:
  - `Bash`, in the foreground or with `run_in_background`: the command (and whether it runs in the
    background).
  - `TerminalStart`: the command that starts the interactive session.
  - `TerminalWrite`: each line the write submits, with the context Orvlet has of the session: the
    program and the command the terminal was started with, **every line submitted to that terminal
    before** (its history, so `eval` of an earlier variable, a function defined earlier or a script
    written by a heredoc and run later is judged with its definition), and any text typed earlier on
    the current line that has not been submitted yet. The history is bounded (64 lines and 16,000
    characters); once a terminal's history is over the bound, or contains a line Orvlet could not
    see (a line submitted while it was unknown, allowed by the user), every further submitted line
    of that terminal asks the user without a model call ("The history of this terminal is too long or
    incomplete to check against your shell policy"). Orvlet does not see state a program builds
    without typed input (for example a REPL's state loaded from a file); the policy judges what was
    typed. Text typed without submitting is reviewed too (it can be a command in a full-screen
    program). Pressing Enter submits the current line and is reviewed with it. `ctrl-d` on a
    non-empty line may hand that line to the program (a program reading lines itself flushes it) or
    only edit it (a shell's line editor), and Orvlet cannot tell which: the pending text is reviewed
    as possibly submitted, and afterwards the current line is unknown **for every program**, so the
    next submitted line asks. On an empty line `ctrl-d` only ends input and is not reviewed. `ctrl-c`, `ctrl-z` and `escape` only
    interrupt and are not reviewed.
    `tab`, arrow keys and `backspace` edit the line in ways the agent cannot see (completion,
    history), so afterwards the current line is unknown; so is it after `ctrl-z` and `escape`, and
    after `ctrl-d` on an unknown line (which asks). After `ctrl-c` the line is empty (the terminal
    discards it). A carriage return inside
    the text submits a line like a line feed. Text with other control characters (tab, escape
    sequences, `ctrl-u`, C1 controls, U+2028/U+2029 and other non-printing characters) cannot be
    judged on its own and asks the user. A terminal whose start command is longer than the model
    can see in full (2,000 characters) asks for every write instead of showing it shortened.
  - Only calls whose permission check allowed them to run. Calls that ask the user anyway are not
    reviewed here (the user decides; when the approval reviewer is on, it receives the policy too and
    must escalate a call that breaks it).
- **Tracking terminal input** (`core/src/tool/terminal-input-tracker.ts`): the terminal tool
  handlers record, per task and terminal, the start command and the text typed since the last
  submitted line, after the write reached the terminal. A write that failed, an editing key, text
  over 8,000 characters, a terminal the tracker has not seen (for example after it dropped old
  entries; it keeps at most 256) all make the current line **unknown**.
- **Writes that cannot be judged on their own ask the user**, without a model call: a
  `TerminalWrite` that submits a line whose earlier part is unknown (including Enter after an
  editing key). The prompt says "This terminal input cannot be checked against your shell policy on
  its own" and offers Allow once / Deny only.
- **Redaction never hides what runs: shell text with a secret never goes to a model.** Every
  attempt to show a redacted command safely leaked in a new way (patterns that reach across spaces,
  quotes and shell syntax; scripts inside a single argument; wrappers such as `bash -c`, `ssh host`,
  `sudo`, `xargs`, `find -exec`, `git -c alias…`, `kubectl exec … sh -c`). So the rule is simple: if
  the secret redaction changes any part of the shell text of a call, the shell policy and the
  approval reviewer do not call the model; the call asks the user ("Secret redaction would hide part
  of this command from your shell policy"; for the approval reviewer an uninspectable hard limit).
  Only shell text that redaction leaves unchanged goes to a model, as written. This covers Bash
  (`command`), TerminalStart (`command`) and TerminalWrite (every submitted line, the text typed
  without submitting, and the terminal's history and start command shown as context). One predicate decides for both paths (`shellTextForModel`,
  `core/src/permission/reviewer/shell-redaction-guard.ts`): it checks the whole value **and** each of
  its lines, and whatever it rejects is a hard limit for the approval reviewer, so the reviewer's
  prompt never contains a placeholder such as "not shown" (a text it cannot show is never sent).
  Before the check, the user's home folder may be written as `~`, only when `HOME` is an absolute
  path without whitespace or shell metacharacters (only letters, digits and `/._-@+`), never in
  text that contains a heredoc (`<<`), and only where it is an unquoted whole shell word or an unquoted word
  prefix followed by `/`, never after an escaped character (`\ `, `\|`, a backslash-newline) and never after a carriage
  return (not a word boundary), with `$'…'` quoting followed to its closing `'` (a `\'` inside does
  not close it); a quoted path, a home folder with a space, or a `HOME` such as `rm` or
  `.` is never rewritten (if redaction would then change the text, the call asks). Any other
  redaction, including another user's home path, makes the call ask. The approval reviewer passes
  the task's own home folder (`facts.homeDirectory`) to the same check and to its prompt. Secrets in
  commands are rare, and asking is always safe.
- **TerminalWrite submits are reviewed with the whole line.** For a write that submits a line with
  text typed earlier (`{ "key": "enter" }`, or text submitted after unsubmitted text), the approval
  reviewer's input carries the full line as the shell policy sees it (`submitted_text`, and the
  earlier part as `pending_line`); when that line is unknown the request is an uninspectable hard
  limit, and when it would be redacted it is too. The reviewer never approves a submit without
  seeing what runs.
  Verification: `core/test/shell-policy-redaction.test.ts` — every probe of both review rounds
  plus `echo Bearer` followed by a second line (a whole value that one line hides), for Bash,
  TerminalStart and TerminalWrite, and the home rewrite cases (quoted paths, a home folder with a
  space, `HOME=rm`, `HOME=.`)
  (including `env X=Bearer rm -rf data`, `sudo -p Bearer rm`, `xargs -I Bearer rm`,
  `find -exec env …`, `bash -c "GH_TOKEN= rm -rf data"`, `ssh host '…'`, `git -c alias.x='!…'`,
  `psql -c "…password= …; drop table"`, `terraform -chdir=Bearer destroy`, `flock`/`script`/
  `watch`/`kubectl exec … sh -c`, `git ghp_…`) asks without a model call for Bash, TerminalStart,
  TerminalWrite and the approval reviewer.
- **The agent cannot switch its policy off (best effort until P14).** A call always asks the user,
  in every mode including Full access, with Allow once / Deny only (the approval reviewer and
  `PermissionRequest` hooks never answer it), when:
  - a file tool (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `ApplyPatch` and other tools with a
    path input) targets a path whose real path (links resolved; for a new file, its folder's real
    path) is `~/.orvlet/cli/approval-reviewer.json`, `~/.orvlet/cli/reviewer-policy.md` or the
    folder `~/.orvlet/cli` itself;
  - shell text (Bash, TerminalStart, TerminalWrite) names either file, names `.orvlet/cli` or the
    `.orvlet` folder in any form (after `~` and `$HOME` expansion, with quotes removed, and with
    `$'…'` strings, brace expansion, globs and `*`/`?` in paths treated as possibly matching);
    uses a `find` name or path pattern (`-name`, `-iname`, `-path`, `-ipath`, `-regex`), which
    also matches dot files, that could match `.orvlet` or a reviewer file; runs `fd` or `fdfind`
    with a pattern (a regular expression) that could match `licy`, `review`, `approval` or `orvlet`,
    with any regular expression that has wildcards, or with no pattern at all (which lists
    everything) while the working folder could contain `~/.orvlet`; goes to the home folder or another
    user's (`cd`, `cd ~`, `cd ~user`, `cd $HOME`, also as `builtin cd` or `command cd`) and then uses
    a relative dot path, `.` or a glob; changes the working folder in any way the check cannot
    follow exactly and then runs anything (the check does not try to track every directory
    change; it fails closed): a `cd` is followed only when it is a whole simple command (`cd`, also
    `builtin cd` or `command cd`) outside any compound statement, function, braces, subshell,
    command substitution, pipeline or background job, with options `-L`/`-P` (parsed flag by flag,
    the last one wins; `--` ends them) and exactly one target that is not `-`, empty, `~user`, a
    variable or a glob. So `FOO=1 cd`, `time cd`, `! cd`, `eval cd`, `cd` in `if`/`{ }`/`( )`/a
    function, `pushd` (including `pushd +N`), `popd`, `chdir`, `cd` with no argument, `cd -` and
    `cd ~user` all make what follows ask, and so does any mention of `CDPATH`. A plain-name target
    (`cd src`) is followed for the Bash tool only, which clears `CDPATH` (in its environment and
    again after the profile snapshot is sourced) and sets `PWD` to its working folder; in an
    interactive terminal such a `cd` makes what follows ask. A followed `cd -L` is resolved three
    ways, `..` collapsed from the logical working folder (the path the Bash tool starts in, as
    named), `..` collapsed from the physical one, and by the kernel from the physical one; when they
    differ (a symlinked workspace, `cd link/..`) what follows asks. A command that creates a link
    (`ln -s`, `cp -s`, `mklink`) makes any later path through one of the names it used ask;
    has a working folder (after following `cd` and links such as a symlink to the home folder) that
    is the home folder or an ancestor of it and uses `.`, a relative dot path or a glob; runs a
    recursive operation (`find`, `fd`, `grep -r`, `rg`, `ls -R`, `du`, `tar`, `zip -r`, `cp -r`,
    `rsync`, `chmod -R`, `chown -R`) rooted at `/`, `/Users`, the home folder or an ancestor of it
    (by path or through a link; on Windows a bare `/` is the current drive's root, or the MSYS root
    in Git Bash, so it counts as an ancestor of every drive path, including `C:\Users\<name>\.orvlet`
    and `C:/Users/<name>/.orvlet`); names a path containing `$PWD` or another variable that could
    lead into the home folder; or names a path that resolves (every path is resolved component by
    component from the left as the kernel does: each prefix through `realpath`, then `..` applied to
    the resolved folder, so `link/../x` follows the link first, and every missing level is kept as
    written, while a link loop or an unreadable folder makes the call ask; file tools are checked
    both by the kernel's resolution and with `..` collapsed first, as a tool may do; `cd -P`
    follows the physical target; the working folder followed
    across `cd`, links in the workspace such as a symlinked folder in the repository resolved, and
    for a glob the part before the first wildcard resolved through links, and any glob whose
    fixed prefix resolves to the home folder or an ancestor of it) into `~/.orvlet`. When the scope
    cannot be resolved, the call asks.
  This is best effort: shell text can reach a file in ways no text check sees (a script, an alias,
  a name built at run time). P14's private-state guard denies shell writes to all of `~/.orvlet` on
  macOS once merged, which closes those; it protects `~/.orvlet/cli/approval-reviewer.json` and
  `~/.orvlet/cli/reviewer-policy.md` among others.
- **Long input is never cut**: the text the model would see (after redaction) is limited to 8,000
  characters for the command or the submitted lines (`SHELL_POLICY_MAX_SUBJECT_CHARS`). Longer input
  is not shortened and not sent: the code itself turns the call into a prompt ("too long for your
  shell policy to be checked in full", Allow once / Deny only). The description is clipped to 500
  characters because it never runs.
- **What the model sees**: the policy (fenced, as the user's own rules), the command or terminal
  input exactly as written (with the user's home folder written as `~`; anything with a secret
  never gets here), the working folder and the task's goal. The policy and the command are
  separated so that text in the command cannot pose as policy; the model is told the command is
  untrusted data. No tools, minimal reasoning, the "Approval reviewer" role model or the task's
  model, query source `shell_policy_review` (never a conversation row), the reviewer's time limit.
- **A policy that cannot be read fails closed.** While the switch is on (or the settings file
  cannot be read or parsed but names `"shellPolicy": "review"`, or cannot be read at all for a
  reason other than not existing), and the policy file cannot be read, is longer than 8,000
  characters or contains a NUL character, every reviewed call asks the user (Allow once / Deny only)
  with the notice "Your shell policy is on but could not be read (<reason>). Fix or remove
  <path>; until then every shell command asks you." Settings shows the same error. A failed read is
  never cached: the next command reads the files again. A switched-on policy with an empty or missing
  policy file still reviews nothing (Settings says "Write a policy first").
- **Verdict**: exactly one JSON object, validated at runtime (`shellPolicyVerdictSchema`, strict):
  `{ "decision": "allow" | "block", "reason": string }` (reason 1–500 characters).
- **Outcomes**:
  - `allow`: the command runs as it would have.
  - `block`: the command does not run.
    - The tool result tells the model "Blocked by your shell policy: <reason>".
    - The timeline shows the call as denied with that reason: a **Denied** label, the command and
      the reason as its output. It is never folded into an "Explore" group. See "Denials in the
      timeline" in `specs/tool-approvals.md`.
    - The log records `shell_policy.blocked` with the tool, the session and the reason, capped at
      200 characters. It never records the command.
  - Invalid reply, time limit, no model, a failed model request, an unreadable policy, input
    that is too long or terminal input that cannot be judged: the command does not run silently; it becomes an ordinary approval prompt for the user with the reason "The shell policy
    reviewer could not check this command (<cause>)." (or the reasons above) and Allow once / Deny
    only (no "always allow"). Neither the approval reviewer nor a `PermissionRequest` hook answers
    this prompt.
- The review runs after the permission check and PreToolUse hooks, before execution; a cancelled
  turn aborts it and the command does not run.
- Verification: `apps/orvlet-cli/packages/core/test/shell-policy-review.test.ts` (verdict parsing,
  prompt separation and redaction, settings/policy reading, and the permission flow: an allowed
  command blocked by the policy never reaches the handler, an allowed command the policy allows runs,
  a reviewer failure turns into a prompt, Full access is still reviewed, a call that asks is not
  reviewed; TerminalStart and each TerminalWrite line are reviewed, a submitted line with unknown
  earlier input asks without a model call, the reviewer's probe `echo <4,100 × a> ; rm -rf data/`
  reaches the model in full, input over the limit asks without a model call, an unreadable or
  over-long policy asks with the notice and is not cached, every executor factory attaches the
  review) and `packages/services/test/approvalReviewerSettings.test.ts` (policy file write and
  size limit, `shellPolicy` preserved across mode changes).

## Ownership and ordering

- Settings: the user-level file; single writer the Host system service; the agent reads it.
- Pending interactions and pause state: `V4InteractionRegistry` in the agent process (one per
  workspace agent process). Reviewer decisions resolve only through it.
- Review execution: `approval-reviewer.ts` in `bootstrap/src/orvlet-protocol` orchestrates one
  review per request id (hard limits, time limit, abort on answer, cancel or pause). The model call
  is `AgentRuntime.reviewApprovalRequest`, which builds the context from the session store and
  runs the role model with minimal reasoning and no tools.
- Event order for one request: `permission_requested` → (registry registration) →
  `permission_reviewer_updated(reviewing)` → `permission_reviewer_updated(recommendation |
  escalated | paused)` → `permission_resolved` (user or reviewer). A reviewer update that arrives
  after the interaction settled is dropped by the projection.

## Verification

- Row 1819: `apps/orvlet-cli/packages/core/test/approval-reviewer-auto-rules-row1819.test.ts`
  (defaults and reset, the hard-deny matcher, the user-rule hard limit without a model call, the
  prompt lists, the denial log bounds), `apps/orvlet-cli/packages/bootstrap/test/approval-reviewer-auto-rules-row1819.test.ts`
  (the refusal with the rule named, the transcript reason, the log, no refusal in Suggest),
  `packages/services/test/approvalReviewerSettings.test.ts` (save, keep, replace, reset, read the
  log) and `packages/ui/test/autoModeRules.row1819.test.tsx` (the tab: lists, defaults, edit, reset,
  recent denials).

- `apps/orvlet-cli/packages/core/test/approval-reviewer.test.ts`: the hard-limit table (every row
  is never approved, including in Auto mode with an `approve`/`low` verdict), verdict schema
  validation and escalation on garbage, disagreement handling, time-limit escalation, redaction.
- `apps/orvlet-cli/packages/bootstrap/test/approval-reviewer-resolution.test.ts`: the reviewer
  resolves through the registry with the "Approved by reviewer" label and no Full access or
  permission updates; a user answer that arrives first wins and a late verdict is a no-op; a client
  cannot claim `reviewerApproval`; pause from a pending or recently approved interaction; settings
  file parsing (missing, invalid, valid).
- Existing permission tests stay green: `packages/ui/test/permissionFullAccessGuards.test.ts`,
  `apps/orvlet-cli/packages/bootstrap/test/*.test.ts`, the sandbox tests.
- Manual check in an isolated profile with a local model: Auto-approve low risk, a task that reads
  a file in the workspace (auto-approved, timeline label shown) and one that writes outside the
  workspace (escalates with the hard-limit reason; the user decides).

## Classifier implementation layout

The existing `hard-limits.ts` entrypoint keeps conservative category classification and shell dispatch. The same pure result construction and path/shell utility functions live in one-way `hard-limit-result.ts` and `hard-limit-paths.ts` leaves. Every hard-limit category, refusal, workspace boundary, shell guard and original public classifier/type export keeps its existing behavior. No model review or approval authority moves into these helpers.

## Automatic decisions list (row 2705)

Above the composer, a collapsed "Reviewer decided N actions automatically" section lists every call in the task that the reviewer approved or refused, each with its tool, risk rating and reason (`collectAutomaticDecisions` over the tool rows' `reviewerApproval` / `reviewerDenial` receipts). It is absent when the reviewer decided nothing. The modes that rate risk, auto-approve low-risk calls and ask the user for the rest are described above. Verified in source Electron by `tests/fixtures/auto-review-list-real-app.row2705.mjs` (`docs/parity-workstreams/receipts/row2705-20261104-l20/receipt.json`): a low-risk write is approved automatically and written to disk, an unrelated write is refused automatically (file not created, `Denied by auto-review (medium risk)` returned to the agent), an ambiguous write is escalated (`decision: "escalate"`) to the interactive permission prompt and written only after user confirmation, and the task lists the two automatic decisions (`approved`/`low` and `refused`/`medium`) while excluding the user-decided call.

## Guided setup (row 2475)

Settings → Models → Approval reviewer has **Set up Auto-review…**, a dialog of three steps. 1 **Reviewer model**: a list of the configured models (or "Same as the chat model"); **Use this model** saves it as the Approval reviewer role default (`setRoleDefault("approvalReviewer", …)`, with the model's reasoning level), and the dialog reopens on the saved choice. 2 **What Auto-review will and will not do**: it approves a complete low-risk request once and refuses a clear conflict with the task or review policy with a reason; it does not decide what it is unsure about, Full access, leaving the sandbox, secrets, network access, destructive Git, changes outside the workspace or installs (those ask you), it never widens a sandbox, grants credentials or installs plugins, and it pauses for a task after three refusals; **I understand** continues. 3 **Turn on**: **Turn on Auto-review** saves the mode `auto_review` through the section's own save (the time limit is kept). Cancelling at any step leaves the mode as it was (a model chosen at step 1 stays saved as the role default). `ApprovalReviewerSetupGuide.tsx`.

**Set up auto mode…** (command palette; also **Guided setup…** above the Mode row in Settings → Models → Approval
reviewer) opens one dialog that walks through the three decisions before anything changes
(`settings/AutoModeSetupDialog.tsx`, open state `lib/autoModeSetupStore.ts`):

1. **Mode**: Auto-review (the default choice), Auto-approve low risk or Suggest, each with its one-line
   description; the current mode is preselected when auto mode is already on.
2. **Reviewer model**: the same picker as Settings → Models → Default models → Approval reviewer
   (`RoleDefaultRow`, "Same as the chat model" or any configured model); choosing a model saves the role default
   at once, like in Settings.
3. **What it will and will not approve**: one sentence for the chosen mode, then the list of requests that always ask
   the user (Full access or leaving the sandbox, secrets and network it cannot see the end of, destructive Git,
   changes outside the workspace, installs and unreadable shell commands, anything it is unsure about).

**Turn on** saves the mode through the existing settings write (keeping the time limit, instructions, shell policy
and environment notes) and says so in a toast; **Cancel**, Esc or closing the dialog changes no mode. The reviewer
model of step 2 is saved when chosen, as in Settings. Verified by
`tests/fixtures/auto-mode-setup-real-app.row2475.mjs` (real app: palette → dialog → mode and model → Turn on; a
cancelled run leaves the mode off).

