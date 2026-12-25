<!--
Bundled release notes (specs/whats-new.md). Settings → What's new shows the section whose heading
is the installed version. Each section starts with "## <version>" and is plain Markdown. Keep the
newest version first. Write only what the release contains; nothing here is fetched from a network.
-->

# Orvlet release notes

## 2026.12.24

- **First public release.** Orvlet is now open source under Apache-2.0, and this app is built from the public source. New versions arrive through signed GitHub releases, and you decide when to install them.
- **Menu bar training monitor** reads the validation buckets of any model in the chosen folder.

## 2026.12.22

- **Annotated image attachments** now send directly from the image preview editor into the active chat composer after redacting or marking up a screenshot.
- **Pure CSS streaming text** renders assistant replies smoothly without SVG mask layers while keeping completed turns isolated from re-rendering.
- **External MCP skills and terminal resume** surface connected `/server:skill` actions in the composer slash menu and recognize `OSC 7577` terminal resume prompts.
- **Local savings and council diagnostics** add a custom numeric USD price editor in the local savings meter and wire live turn telemetry into the prompt-cache inspector and harness preset switcher.
- **Packaged terminal helper checks** verify the unpacked `node-pty` `spawn-helper` permissions before signing and in the installed-app release doctor.

## 2026.12.16

- **Local file questions** give Qwen3-1.7B clearer instructions to read the file before answering and return just the value when you ask for it.
- **Update checks** verify Orvlet’s signature before showing a new release. You decide when to download and install it.
- **Full access** takes a separate confirmation. Clicking the row once selects it. Choose Confirm, press Enter or click it again to grant access for this task.
- **File changes** made between turns no longer trigger repeated model requests when you reopen a task after Undo. Orvlet still checks for newer edits before writing.
- **Undo** shows which files changed while you were reviewing them. If you chose to undo edits before regenerating an answer, Orvlet waits for a successful undo before it asks the model again.
- **Forked conversations** keep their own history when you delete the original task. You can continue the fork after restarting Orvlet.
- **Temporary chats** stay out of the command-line session list and cannot be forked.
- **Task folders** check Git branch names before creating a checkout. Existing folders keep their saved labels even when a new checkout requires a different branch name.

## 2026.12.14

- **Find a 10× improvement** is an Orvlet favorite. Type `/10x` or choose it from `/presets` to draft an investigation. You can edit the question before sending. All ten personal slots stay yours.
- **Large text previews** index each page as it arrives so you can start reading while the rest of the file loads. After you save an edit, the read-only preview shows the updated file through the last line.
- **Large Markdown previews** let you select and copy the full source, including sections outside the visible area.
- **File previews** keep your place when you resize a PDF. You can follow links in a separate PDF window.
- **Open in Finder** reveals app bundles and opens ordinary project folders, including folders named `next.js`.
- **Task approvals** keep the Confirm button in view above the message box when space allows.
- **Imported conversations** open as history. Continuing or forking a conversation requires fresh approval for tools that need it.
- **Workspace hooks** check that approval is still in effect before running in a linked worktree.
- **Phone questions** support written answers and attachments. You can still see the choices when answering is turned off.
- **Design drafts** let you edit the text of a new prototype before saving it to the project.
- **Local HTML previews** keep selected elements tied to the file you picked them from.
- **Background activity** follows a preset requested by an authorized running task. Plan tasks cannot change these preferences.

## 2026.12.13

- **Find in a conversation** keeps your match selected while tools run. Close Find to return cards to their previous state.
- **Settings** keeps unfinished edits when you retry reading a repaired settings file.
- **Stop** pauses queued messages. You can resume the queue or send a new message when you are ready.
- **File links** can highlight several line ranges in the same preview.
- **Export logs** leaves out crash dumps and the Host compile cache.

## 2026.11.18

- **Project folders.** Keep related folders in the same project for agent tools, search, and Git.
- **Desktop themes.** Light and dark themes include panoramic backdrops behind the workbench.

## 2026.10.20

- **Project folders and local desktop tools.** Includes **Project folders** and the local desktop tools described in the notes below.

## 2026.10.17

- **Local Host startup fix and Project folders.** Keeps the account-connectors host registered during service startup so Local Host starts reliably, along with **Project folders** and the local desktop tools described below.

## 2026.10.11

- **Project folders and local desktop tools.** Includes the Gemma 3 role-alternation fix alongside the capabilities described in the notes below.

## 2026.10.5

- **Project folders and local desktop tools.** Includes the local desktop tools and workspace capabilities described in the notes below.

## 3.14.0

### New

- **Project folders.** A project can include additional folders, such as a shared library next to
  the app. The agent's file tools, search, the Git panel (one repository at a time) and the command
  sandbox treat them like the main folder; paths outside all of the project's folders stay outside.
  Settings → Project folders.
- **Shortcuts and Spotlight.** `orvlet://` actions for the Shortcuts app: ask Orvlet in a project
  (you confirm the task in Orvlet, and it runs in Ask before changes), open a task, and search tasks.
  Recent task titles can be shown in Spotlight; this is off unless you turn it on.
- **What's new.** This page: the installed version, its build and these notes, read from the app
  itself.
- **Orvlet Engine.** JSON-schema constrained output, log probabilities, Ollama-compatible routes, a
  live monitor page, embeddings, on-device transcription and system voices, and a models library
  with Hugging Face search, license gating and resumable checksummed downloads.
- **Knowledge collections.** A local index of folders, files and PDFs that the agent searches with
  cited results. Secret files are never indexed.
- **Use Orvlet from other apps.** Orvlet can be an MCP server for other apps on this Mac (off by
  default). You confirm every new task in Orvlet.
- **Precise editing.** ApplyPatch, structural search and edit, and repeat-tool reminders.
- **Scheduled tasks and loops.** Missed runs can catch up; `/loop`, `/heartbeat` and `/ralph` run
  with budgets and stop conditions and never raise permissions.
- **Credential pools and profiles.** Rotation on rate limits, profiles that cannot raise
  permissions, folder-scoped models and model cycling.

### Changed

- The desktop app is for Apple Silicon Macs only. Linux remains supported as a remote workspace host.
- Workflow actors and the Explore subagent follow the parent task's permission mode.

### Security

- Many fixes found in verification, including secret-file links in patches, case-insensitive
  deny and ask path rules, refused cross-origin redirects for requests with credentials, and caps on
  task-start confirmations from other apps.
