# Clone a repository and find repositories

## Goal

From the sidebar's **Add project** menu (the **+** next to Projects) a user can:

- **Clone repository…**: enter a Git URL and a destination folder, watch the clone's progress and
  have the new folder open as a project when it finishes;
- **Find repositories…**: scan folders they choose for Git repositories, see each one's branch and
  last commit, and open any of them as a project.

Both use the user's own `git` with the user's own configuration and credentials. Orvlet never asks
for, stores or logs a credential, and never scans or clones anything the user did not ask for.

## Ownership

- The window's **Local Host** runs both, through `IGitService` (`cloneRepository`,
  `getCloneStatus`, `cancelClone`, `getDefaultRepositorySearchFolders`, `findRepositories`),
  implemented in `packages/services/src/git/repositoryClone.ts` and
  `packages/services/src/git/repositoryDiscovery.ts`. The UI always calls the **local** Host's Git
  service (`localHostServices`), also while a remote workspace is active: the clone destination and
  the scanned folders are on this Mac.
- Clone jobs live in the Local Host's memory (at most 4 at a time, finished jobs kept 10 minutes for
  the window to read). Nothing is persisted. The window polls `getCloneStatus` every 500 ms for the clones it
  started ("Background clone" below); a clone started by another window is not followed here. The last chosen parent
  folder is remembered per viewer (`orvlet-clone-parent`).
- Opening the result as a project goes through the same path as **Open folder**
  (`openWorkspacePath` in `useRootPlatformEffects`), reached through the renderer-local request
  channel `packages/ui/src/lib/workspaceOpenRequests.ts`.

## Clone

### URL validation (`validateCloneUrl`, pure, in `@orvlet/shared`)

Accepted forms only:

| Form | Example |
| --- | --- |
| `https://host[:port]/path` | `https://github.com/org/repo.git` |
| `ssh://[user@]host[:port]/path` | `ssh://git@example.com/org/repo.git` |
| scp-like `user@host:path` | `git@github.com:org/repo.git` |

Refused, with an English reason:

- any other scheme: `http:` ("Use https or ssh"), `git:`, `file:`, `ftp:`, `ext::`, `fd::` and every
  `<transport>::<address>` form, and plain local paths;
- a URL or destination that starts with `-` (option injection such as `--upload-pack=…`,
  `-u…`, `--config=…`), and any URL containing whitespace, control characters, a backslash, or a
  newline;
- an `ssh://` user name that starts with `-` (also percent-encoded, such as
  `ssh://-oProxyCommand=…@host/…`) or contains whitespace or control characters;
- credentials in the URL: any `user:password@` part, and any user name in an `https` URL
  (tokens are often passed as the user name). Use the Git credential helper instead;
- an empty host, a host starting with `-`, a scp-like form whose host contains `/`, and a URL longer
  than 2,048 characters.

The destination must be an absolute path whose parent folder exists; the target folder must not
exist or must be an empty folder. The default destination is `<chosen parent>/<repository name>`,
where the name is the last path segment without `.git`, restricted to letters, digits, `.`, `_`
and `-` (anything else becomes `-`; `.` and `..` are refused).

### HTTPS fallback after a refused SSH key (row 3037)

`CloneRepositoryRequest.allowHttpsFallback` (default off) lets one clone retry over HTTPS when the
SSH attempt fails with a refusal of the key or host (`Permission denied (…)`, `Host key verification
failed`, `no matching host key`, `Authentication failed`). It applies only to `ssh://` and scp-like
URLs (`sshCloneUrlToHttps`); a network or path failure never triggers it. The retry happens at most
once, removes only what the first attempt left in the destination, and is visible: the status carries
`fellBackToHttps: true` and the phase restarts. Cancel during the switch cancels the job. Nothing
else is retried. `httpsFallbackSourceForTesting` (tests only, needs `allowFileProtocolForTesting`)
maps the HTTPS URL to a local source.

### Running Git

```
git -c protocol.allow=never -c protocol.https.allow=always -c protocol.ssh.allow=always \
    -c core.fsmonitor=false clone --progress --no-recurse-submodules -- <url> <destination>
```

- Argument array, no shell; the `--` ends option parsing, so neither the URL nor the destination
  can become an option.
- Environment: the Host's Git environment plus `GIT_ALLOW_PROTOCOL=https:ssh` (also restricts any
  transport Git starts on its own), `GIT_TERMINAL_PROMPT=0` (no hidden prompt that would hang), and,
  only when the user has not set `GIT_SSH_COMMAND` or `GIT_SSH`, `GIT_SSH_COMMAND="ssh -o
  BatchMode=yes"` so SSH fails instead of waiting for a password or a host-key question it cannot
  show. The user's credential helper, SSH agent and `~/.ssh/config` apply as usual.
- Progress: Git's `--progress` lines on stderr (`Counting objects`, `Compressing objects`,
  `Receiving objects: 45% (…)`, `Resolving deltas`, `Updating files`) become `{ phase, percent }`.
  The last 20 lines of stderr are kept for the error message (a line containing `://user:pass@` is
  redacted).
- Cancel sends SIGTERM (SIGKILL after 3 s) to Git and removes the destination folder only if the
  clone created it. A failed clone removes the folder it created the same way. The status turns
  `failed` or `cancelled` only after that removal has finished, so a poll never sees a terminal
  state while the created folder still exists.
- Status: `{ cloneId, state: "running" | "succeeded" | "failed" | "cancelled", phase, percent,
  destination, error? }`.
- **Tests only:** `createRepositoryCloneService({ allowFileProtocolForTesting: true })` accepts an
  absolute local path and adds `file` to the allowed protocols. It is a constructor option of the
  service factory, not reachable from settings, RPC or the renderer. The Host sets it only when the
  environment variable `ORVLET_TEST_ALLOW_FILE_CLONE=1` is present at start (used by the isolated
  desktop run to clone a scratch bare repository); nothing in Orvlet sets that variable.

## Background clone (row 3037)

**Clone** in the dialog starts the Host job and closes the dialog at once. The project is open from that moment:

- **A row and a page.** The sidebar's Projects list shows `Cloning <name> NN%` (`pending-clone-row`); choosing it
  opens the clone's page (the `pending-clone` main view) with the progress bar, the phase and **Cancel clone**.
  The window, not the Host, keeps this view (`pendingCloneStore`); the Host keeps the job. Closing the app ends
  both.
- **First prompt held.** The page has a composer. A prompt written there is *held*: it shows as "Held until the
  checkout is ready" and nothing is sent. When the clone has succeeded **and** the folder is open as a project
  **and** its conversation connection is ready (the project's pane provider mounts only then), the held prompt is
  sent once as the first input of a new task in that project (`createSession` with `firstInput`, build mode, no
  plan). A prompt written after the clone finished is sent the same way. A failed or cancelled clone keeps the
  prompt held; nothing is sent to a folder that does not exist.
- **Cancel.** Stops Git and removes only the folder this clone created (a destination that existed and was empty
  is left as it was). The page says so.
- **Retry.** A failed or cancelled clone shows a toast with **Retry** (failures) and a banner on the page with
  **Retry** and **Dismiss**. Retry starts one new Host job with the same address, destination and options; the held
  prompt stays. Nothing retries by itself.
- **SSH to HTTPS.** The dialog has **If an SSH key is refused, try HTTPS once** (off by default; the clone sends
  `allowHttpsFallback`). A refused key (`Permission denied (publickey)`, host key refusal) then clones once over
  HTTPS from the address derived from the SSH one (`HTTPS fallback after a refused SSH key`), the page shows "The
  SSH key was refused, so Orvlet cloned over HTTPS once instead." and the Git credential helper applies. Without
  the switch a refusal is a plain failure.
- **When it finishes.** Success opens the folder like **Open folder** (the page gives way to the project) and
  toasts "Cloned <name>". A clone started in one window is followed only by that window.

Tests only: `ORVLET_TEST_CLONE_HTTPS_SOURCE=<path>` (honoured only together with `ORVLET_TEST_ALLOW_FILE_CLONE=1`)
makes the HTTPS leg clone from a local bare repository instead of the network. Nothing in Orvlet sets it.

## Find repositories

- The dialog starts empty. **Add folder…** uses the native folder picker; **Suggested folders**
  lists `~/git` and `~/Developer` when they exist (`getDefaultRepositorySearchFolders`, which only
  checks those two paths) and adds them only when clicked. Nothing is scanned until **Scan** is
  pressed. There is no background or scheduled scan and no watcher.
- `findRepositories({ roots, maxDepth })`: breadth-first walk of each root, depth limit 3 (1–6
  accepted), at most 20,000 folders visited and 500 repositories returned per scan (the result says
  when a limit stopped it). A folder containing `.git` (folder or file, so linked worktrees and
  submodules count) is a repository; its subfolders are not walked. Symbolic links are not followed.
  Hidden folders and `node_modules`, `vendor`, `Library`, `.Trash`, `build`, `dist`, `target` and
  `Pods` are skipped. Unreadable folders are skipped silently.
- For each repository (4 at a time, 5 s timeout each): current branch
  (`git symbolic-ref --short -q HEAD`, else "detached"), last commit subject, short hash and time
  (`git log -1 --no-show-signature --format=%h%x00%ct%x00%s`), or "No commits yet".
- A scanned folder is not a project the user opened, so its own `.git/config` must not make Git run
  a program: both commands run with `-c log.showSignature=false -c core.fsmonitor=false
  -c core.hooksPath=/dev/null` (command-line configuration wins over the repository's). Without
  this, a repository with `log.showSignature=true`, `gpg.program=<script>` and a signed-looking
  commit ran the script during a scan.
- The list shows name, full path, branch and "subject · 3 days ago"; **Open** opens it as a
  project, and it is sorted by last commit time. The folders added to the dialog are remembered per
  viewer in browser storage (`orvlet-repository-search-folders`) as a convenience; the first time
  the list is empty.

## Verification

- `packages/services/test/repositoryClone.test.ts`: URL validation (every accepted form; `file:`,
  `ext::`, `fd::`, `git:`, `http:`, local paths, leading `-`, `--upload-pack=` in URL and
  destination, whitespace and control characters, credentials, bad hosts), destination checks,
  folder-name derivation, progress parsing, and a real clone of a scratch bare repository through
  the test-only file override (success, progress reaching 100, failure cleans the folder, cancel).
- `packages/services/test/repositoryDiscovery.test.ts` (scratch folders only): depth limits (a
  repository at depth 4 found only with depth 4), nested repositories not walked, skipped folders,
  symlinks not followed, `.git` files, the result cap, branch and last-commit metadata, and a
  hostile repository whose config names `gpg.program` and `core.fsmonitor` programs (neither runs).
- Real app (isolated profile): clone a scratch bare repository and scan a scratch folder, with
  screenshots. A clone from the internet is never part of a test.
- `tests/fixtures/background-clone-real-app.row3037.mjs` (row 3037): the project's page opens during a slow clone, a
  prompt written there is held, Cancel removes only the created folder, a failure shows the toast and banner Retry,
  the HTTPS fallback switch, and the held prompt starts a task once the clone and the project are ready.
