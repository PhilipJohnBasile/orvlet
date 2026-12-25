# orvlet:// links for recipes and MCP servers

## Goal

A user can share a recipe or an MCP server setup as a link, and whoever opens the link sees exactly
what it contains before anything is saved. Links are a convenience for moving configuration between
people; they are never a way to run something. Everything a link carries is untrusted input from
whichever app opened it (a browser, a chat app, a document).

References: Goose shares recipes (`goose://recipe?config=…`) and installs extensions
(`goose://extension?cmd=…&arg=…`) through deep links; Orvlet follows the same idea with a stricter
confirmation, validation and allowlist.

## Link forms

| Link | Meaning |
| --- | --- |
| `orvlet://recipe?config=<base64url JSON>&name=<file name>` | Import one recipe (`specs/recipes.md`). `name` is optional. |
| `orvlet://extension/install?name=…&id=…&cmd=…&arg=…&env=…&description=…` | Add a stdio MCP server. `orvlet://extension?…` is the same. |
| `orvlet://extension/install?name=…&id=…&url=https://…&transport=http\|sse` | Add a remote MCP server. |
| `orvlet://ssh/open?host=…&user=…&port=…&folder=…&prompt=…` (or `orvlet://ssh?…`) | Open a new session on an SSH host with the prompt in its draft, after a confirmation (below). |
| `orvlet://new?prompt=…&workspace=…&repo=…&provider=…&model=…&pr=…` | Open a draft in the matching open local project after the review sheet (below). |
| `orvlet://task/<id>[?workspace=…]` | Open a task on this Mac (the same action as `orvlet://shortcuts/open-task`). |
| `orvlet://workspace/open?path=…` | Unchanged: open a folder after a confirmation (`specs/standalone-desktop.md`). |

Parsing and validation are one pure module shared by Main and the renderer
(`packages/shared/src/orvlet-links.ts`, `parseOrvletShareLink`):

- The whole link is at most 96 KiB. `orvlet:` is the only scheme; a user name, password or port in
  the link is refused. Unknown query fields and repeated single-valued fields are refused (so a
  field cannot be smuggled past the sheet). Control characters (C0, DEL, C1) are refused in every
  field.
- **Recipe.** `config` is base64url (checked before decoding and limited to what decodes to 64 KiB,
  the recipe file limit), decoded as strict UTF-8 JSON and validated by the recipe schema
  (`validateRecipeDefinition`), so every recipe rule applies: no unknown keys, declared
  placeholders only, no parameters in the check command, `settings.mode` only `build` or `plan`.
  `name` must be a recipe name; without it the name is the title's slug.
- **Extension.** `name` (at most 120 characters) is required; `id` is the MCP server name
  (`[a-z0-9][a-z0-9_-]{0,63}`, default the slug of `name`); built-in server names (`node_repl`,
  `apple_data`, `computer-use`) are refused. Exactly one of `cmd` and `url`:
  - `cmd` is one program: a bare name (`[A-Za-z0-9][A-Za-z0-9._+-]{0,127}`) or an absolute path
    without `.`, `..` or empty parts; whitespace is refused (arguments go in `arg`). A program other
    than the usual launchers (`npx`, `uvx`, `uv`, `node`, `python3`, `python`, `docker`, `bunx`,
    `deno`, `pnpm`) is accepted with a note in the sheet. At most 64 `arg`, each at most 4,096
    characters.
  - `env` names an environment variable, optionally with a description (`KEY` or
    `KEY=description`); at most 32, no duplicates. **A link never carries values.** Variables that
    change how programs load code or find executables are refused: `PATH`, `HOME`, `SHELL`, `ENV`,
    `BASH_ENV`, `NODE_OPTIONS`, `NODE_PATH`, `ELECTRON_RUN_AS_NODE`, `PYTHONPATH`, `PYTHONSTARTUP`,
    `PYTHONHOME`, `PERL5OPT`, `PERL5LIB`, `RUBYOPT`, `RUBYLIB`, `JAVA_TOOL_OPTIONS`,
    `GIT_SSH_COMMAND` and every `DYLD_*`, `LD_*`, `NPM_CONFIG_*` and `ORVLET_*` name.
  - `url` must be `https`, or `http` only for this Mac (`localhost`, `127.x.x.x`, `::1`); no user
    name or password. `transport` is `http` (default) or `sse`; `arg` and `env` are refused with a
    URL.

## Flow and ownership

```text
macOS open-url / second instance / launch argv
  → Main handleDeepLink → isOrvletShareLinkUrl? → OrvletShareLinkRouter (Main)
      parse + validate, queue { id, receivedAt, url (≤ 4 KiB shown), result } for the target window
      focus that window, send orvlet:share-links-opened
  → renderer OrvletLinkHost: takePendingOrvletLinks() → OrvletLinkSheet (one at a time)
  → user confirms → recipeService.saveRecipe / MCP writer (both re-validate)
```

- **Main** owns only the bounded queue (at most 10 links; a flood keeps the newest) and the routing:
  the target is the focused main window, else the most recently focused one
  (`resolveMainCommandWindow`); with no window the link waits and a window is created. A closed
  window's links go to the next window that asks. Main never logs the link text (a recipe link
  carries the whole recipe), only its kind. The IPC channels are `orvlet:share-links-take-pending`
  (invoke; answers only the asking window's links) and `orvlet:share-links-opened`, both behind the
  IPC sender gate.
- **Renderer** shows the sheet and sends the command; it keeps only the queue of links it took.
- **Local Host** (recipes) and the local MCP writer validate again when saving.
- The workspace link keeps its native confirmation dialog and folder checks.

## SSH session link (row 1924)

Product rule: `orvlet://ssh/open` names an SSH host, optionally a user, port, an absolute project
`folder` on the host and a `prompt`. It is parsed by `parseOrvletSshLink`
(`packages/shared/src/orvlet-ssh-link.ts`) with the same rules as the other links (whole-link limit,
no user name, password or port in the URL authority, unknown or repeated fields refused, control
characters refused; the prompt may hold line breaks and tabs, at most 8,000 characters). `host` must
be a valid SSH host name that does not start with `-`; `user` is `[A-Za-z0-9_][A-Za-z0-9._-]{0,63}`;
`port` 1 to 65535; `folder` an absolute path without `..` escapes. **A link never carries a password,
key, passphrase, command, jump host or host-key answer**; those fields are refused as unknown.

Flow and ownership: Main queues and routes the link like every share link. The renderer's sheet
(`OrvletSshLinkReview.tsx`) shows host, user, port, folder, the exact prompt and the source, and
nothing happens until **Connect**. Connect asks Root (`sshLinkEvents.ts`) to open the SSH connection
dialog with host, user and port filled in; the user signs in there (password, key or agent) and the
host key is verified as for any connection. When the connection is up, the link's folder is opened
as the workspace (a failure shows the usual directory error and the user can pick another folder).
Root then starts a new session in that remote workspace with the prompt as its draft; it is **not
sent**. Closing the dialog before the workspace opens drops the pending prompt. Root holds the
pending prompt; nothing is persisted.

The new-task target carries the exact Host route: activation gives Root only the workspace path and
identity, and `resolveActivatedRemoteWorkspaceTarget` (`useRootWorkspaceActions.ts`) looks the
bound session up in the remote session store and passes its `remoteSessionId` and credential-free
target. A remote identity alone is refused as a new-task target, so passing path and identity only
meant no task was created and the prompt was lost (row 1924 defect, 2026-11-02).

Acceptance: a link `orvlet://ssh/open?host=dev.example.com&user=me&folder=/srv/app&prompt=Fix%20the%20build`
shows the sheet; Cancel changes nothing; Connect opens the connection form for `me@dev.example.com`;
after signing in, `/srv/app` opens with a new session whose composer holds "Fix the build".
Tests: `tests/orvlet-ssh-link.row1924.test.ts` (parsing, routing, refused fields),
`packages/ui/test/orvletSshLinkReview.row1924.test.tsx` (the sheet shows every field, Connect
raises the request once, Cancel raises none, the form prefill hook fills host, user and port),
`packages/ui/test/orvletSshLinkDraft.row1924.test.ts` (the activation resolves to the exact Host
session, the path+identity shape is refused, a missing or mismatched session stays fail-closed).

Executed (2026-11-02): a bundle built from this checkout, opened through LaunchServices
with `orvlet://ssh/open?host=127.0.0.1&…` on a disposable profile; the sheet showed every field,
Connect prefilled host, user and port, a real SSH sign-in to an unprivileged sshd accepted that
server's host key, the link's folder opened as the remote workspace, and the prompt became the new
session's draft (no model request, the text stayed in the composer). The w36 run failed at the last
step because the activation passed only path+identity to the new-task resolver, which refuses a
remote identity without the exact Host; `resolveActivatedRemoteWorkspaceTarget` now supplies it.
Receipt `docs/parity-workstreams/receipts/w59-20261030/1924/`, fixture
`tests/fixtures/ssh-link-real-app.row1924.mjs`.

## Confirmation sheet

The sheet shows, before anything is saved:

- a notice that the link came from outside Orvlet, that anyone can make such a link, and that
  nothing is saved or run until the confirm button is pressed;
- **Recipe:** title, description, instructions, the prompt (exact text), every parameter (type,
  required, default, options), model, reasoning and mode, the success check command (exact text,
  with a note that it runs only when the user starts the recipe from the recipe dialog, in the
  command sandbox, and for a project recipe only in a trusted folder), the suggested schedule (not
  scheduled by importing), where to save (Your recipes, or This project for a local project) and
  the file name. **Save recipe** calls `saveRecipe` without overwrite, so an existing recipe of the
  same name is never replaced ("A recipe named … already exists."). Nothing starts.
- **MCP server:** name, description, server name, the command and each argument on its own line
  (exact text), each environment variable name with its description and an optional value field
  (values are typed by the user, stored in the MCP configuration file like values entered in
  Settings → MCP), or the URL and transport; the notes (unusual launcher, plain http on this Mac);
  the extension allowlist decision (`specs/extension-allowlist.md`); a clash with an existing
  server name. **Add server** is disabled while the allowlist blocks the server or the name is
  taken. The entry is written as a user MCP server that is **off** unless the user turns on "Turn
  on after adding"; nothing is started by adding it.
- The link itself (source), in a scrolling monospace box.
- An invalid link shows "This link can't be used" with the validation error and the source; nothing
  else can be done with it.

## Copy link

The New task from recipe dialog has **Copy link** for the selected valid recipe:
`buildRecipeShareLink` validates the recipe and writes `orvlet://recipe?config=…&name=…` to the
clipboard (refused when it would exceed the limits). Recipes are the only thing Orvlet shares as a
link; MCP server links are written by hand or by other tools.

## Scheme registration

The `orvlet` scheme is declared only in the packaged app's `Info.plist` (`electron-builder.config.js`
`protocols`) and registered with LaunchServices only by a packaged app
(`decideProtocolClientRegistration`); development and test runs never call
`setAsDefaultProtocolClient` unless `ORVLET_REGISTER_PROTOCOL_HANDLER=1` is set on purpose. The
development copy of Electron (`packages/desktop/scripts/devElectronAppBundle.mjs`) no longer declares
the URL type (bundle format 5 rebuilds older copies without it), so launching it cannot make it a
handler either. Tests
trigger the handler from Main (`app.emit("open-url", …)`), never through the operating system.

## Failure semantics

A link that fails validation is shown as invalid; it is never partly applied. A save that fails
(name taken, allowlist, file system) leaves the sheet open with the error. Links are not retried or
persisted: a link that arrives while the app quits is lost.

## Verification

- `tests/orvlet-links.test.ts`: recipe and extension parsing, size limits, base64 and UTF-8 errors,
  unknown and repeated fields, control characters, command and path rules, forbidden environment
  variables, URL rules, reserved names, Copy link round trip, the server entry built from a
  confirmed link (values only from the user, off by default), and Main's queue (routing to a window,
  bound, window close).
- Real desktop run (isolated profile): a recipe link, an extension link blocked by the allowlist and
  an invalid link triggered from Main show the sheet with every field; saving the recipe writes the
  file and nothing runs.
- `tests/finder-open-folder.test.ts`: the Finder service (Services ▸ **Open in Orvlet**) installed
  into a temporary HOME (valid property lists, Finder context, folders only, rewritten only when
  changed, nothing on other platforms); its script run with a file and a folder hands Orvlet
  `orvlet://workspace/open?path=<encoded folder>`; Main's handler asks before opening (Cancel opens
  nothing), holds the request until the window's renderer is ready and then delivers it, delivers at
  once to a ready renderer, and refuses network paths (no prompt) and missing folders. Electron is a
  scripted stand-in and the script's `open` is a recorder.

## Draft link (row 3188)

`orvlet://new` is parsed by `packages/shared/src/orvlet-new-link.ts`. Only `prompt`, `workspace` (absolute
path), `repo`, `provider`, `model` and `pr` are accepted; repeated or unknown fields are refused, and a
permission-style field (`mode`, `permission*`, `approval`, `yolo`, `sandbox`, `auto*`, `send`, `submit`) is
refused by name, so a link cannot change the permission mode or send. Zero-width, bidirectional and tag
characters are removed from the prompt and the sheet says so; the prompt is cut to 8,000 characters (also
with a notice). The sheet (`OrvletNewLinkReview.tsx`) names the matching open local project (exact path, else
a project folder named like the repository when exactly one matches) and **Open draft** puts the text in a
new-task draft there; nothing is sent. `model` (with an optional `provider`, matched by id or display name, case-insensitively) is applied to the new draft only when it names a model the user can already
select (`resolveDraftLinkModel`, `useDraftLinkModel`); otherwise a notice says it is unavailable and the draft keeps the user's own choice. `pr=N` puts
"Pull request #N" at the top of the draft text. **Draft links the app builds** (`buildOrvletNewLink`, text capped at 8,000 characters, never a permission field):
the assistant message Copy menu has **Copy as draft link** (the active project's folder as `workspace`), and the command palette has **Copy draft link from clipboard text**. `orvlet://task/<id>` is turned into the shortcut open-task action in Main
(`extractTaskLinkId`, id limited to `[A-Za-z0-9_.:-]{1,128}`). The task menu's **Copy task link** copies `orvlet://task/<id>?workspace=…` (ids outside
`[A-Za-z0-9_.:-]{1,128}` fall back to the `orvlet://shortcuts/open-task` form); `parseShortcutUrl` reads both forms as the same
open-task action, so pasted links still become task chips (row 3188).
