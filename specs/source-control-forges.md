# Source-control forges: accounts and pull-request providers

Rows 3036, 3031, 3032, 3033, 3034, 3035. Builds on `specs/github.md` and `specs/gitlab-merge-requests.md`.

## Principles

- The Host that owns the workspace runs every forge call. The renderer never receives a token; it sees the detected
  method and account name only.
- Orvlet operates no forge service, OAuth application or credential store of its own. A token is saved only when the
  user pastes one, in the Host's OS-backed credential service (fails closed when unavailable), under
  `forge:<kind>:token:<host>` (GitHub uses its existing canonical `github:token:<host>` owner). Saving, replacing or clearing one host's token never touches another host's entry.
- Nothing runs in the background. Calls follow an explicit action (including typing a reference token as described below). No call is retried with the same method.
- Arguments are arrays; no shell. Secrets are redacted from every error before it leaves the Host.

## Repository and kind

`parseForgeRemote(url)` accepts https, ssh and scp-style URLs, including `host:owner/repo` (no user), a server under a
sub-path (`https://host/gitea/owner/repo`), Azure DevOps (`dev.azure.com/org/project/_git/repo`,
`ssh.dev.azure.com:v3/org/project/repo`, and the legacy `org.visualstudio.com[/DefaultCollection]/project/_git/repo`)
and pasted GitHub Enterprise URLs. The kind is known for github.com, gitlab.com, bitbucket.org, codeberg.org,
dev.azure.com and `*.visualstudio.com`; otherwise a host whose name contains `gitlab`, `forgejo`, `gitea` or
`gitcafe`; otherwise the user chooses the kind for that host in the account list (stored per host, never guessed).

## Auth precedence per host (row 3036)

For one `(kind, host)` the Host resolves exactly one method, in this order:

1. **Off.** The user turned the host off: no method, no call.
2. **Saved token** the user pasted for this host.
3. **Environment token**, only when the user enabled "Use <VAR> from the environment" for this host. The default is
   off: reading an environment variable is a deliberate per-host choice, not implicit. Variables: `GITHUB_TOKEN` or
   `GH_TOKEN`, `GITLAB_TOKEN`, `FORGEJO_TOKEN` or `GITEA_TOKEN`, `BITBUCKET_TOKEN` (with `BITBUCKET_EMAIL` or
   `BITBUCKET_USERNAME` for an app password), `AZURE_DEVOPS_EXT_PAT`, `CAFE_TOKEN`.
4. **The host's CLI** (`gh`, `glab`, `fj` then `tea`, `az`, `cafe`) signed in for the host.
5. **None.** The interface says what to install or paste.

Unreadable saved credential storage is an error, never absence: resolution stops without trying
another account, environment token or CLI. The user can unlock storage and retry. A host turned
off performs no credential reads or CLI probes, including when secure storage is unavailable.

GitHub Source control and GitHub operations share the canonical GitHub credential owner. Saving and
clearing in either interface changes only `github:token:<host>`. Historical `forge:github:token:<host>`
entries remain untouched and are never selected automatically; a user must explicitly paste the desired
token to select it in canonical storage. No credential is copied, deleted or migrated implicitly.
Saved host-policy files fail closed when unreadable or malformed; only an absent file defaults to an
empty policy. An unavailable explicitly selected CLI account refuses execution instead of selecting
another account. Every GitHub read, write and cached-read admission follows the same host policy;
CLI-only operations receive the chosen credential or explicitly selected CLI account without ambient
token overrides. Policy changes invalidate the meaning of prior successful reads.

The status for each host shows the method, the account (CLI account name, or the login the token resolves to), every
CLI account found for the host, whether a token is saved, and the environment variable name. When several CLI
accounts exist for a host the user may pick one (stored per host); the pick is passed to the CLI per command where the
CLI supports it (`tea --login`). Orvlet never switches the user's CLI account and never reads a CLI's token file.
GitCafe's order is saved token, `CAFE_TOKEN`, then `cafe` login (environment token is always on for it, per the
provider's documented order, still shown in the status).

## Providers

- **GitLab** (3031): glab only. Create, edit title and description, approve, request changes (a review comment plus
  `glab mr unapprove`-style revoke is not used; request changes posts a discussion note and revokes the user's
  approval), line comments (`glab api` discussions with a position), request reviewers (`--reviewer`), merge using only
  a method the project allows (squash/rebase/merge read from the project), checks (`glab ci status` / pipelines).
- **Forgejo / Gitea** (3032): `fj` preferred, `tea` fallback (also used for URL-subpath servers and for the actions fj
  cannot do non-interactively: approve and request changes). Saved token and enabled environment token use the
  Forgejo/Gitea REST API (`/api/v1`) at `<origin><subpath>`. The server is chosen by the full repository URL when
  several logins exist.
- **Bitbucket Cloud** (3033): saved scoped token (Bearer) or Atlassian email plus API token (Basic), then documented
  environment variables; REST `https://api.bitbucket.org/2.0`. A declined pull request is not offered Reopen.
- **Azure DevOps** (3034): `az` with the `azure-devops` extension (`az repos pr ...`); comment edits are sent to the
  host website (the service returns the web URL instead of editing).
- **GitCafe** (3035, 3290) uses a saved token, `CAFE_TOKEN`, then the `cafe` login in that order.
  It reads and merges pull requests and restacks layers by merging the lower layer's result.
  Line comments are unavailable. Carry the CLI's `headOid` or `headSha` into the reviewed head.
  Follow the [GitCafe API](https://git.cafe/api/openapi/json) for the merge. Read the pull request
  from `<api>/repos/<owner>/<repo>/pulls/<number>`. Refuse a changed pinned head, a different pull
  number, an unknown route, or a missing or invalid version or commit. Send a single POST to its
  `/merge` endpoint with a fresh `requestId`, `expectedVersion`, reviewed `headOid`, `baseOid` and
  `strategy` so the server can compare the exact revision at commit time. A provider route uses
  `observedBaseOid`. A native route reads the target branch's current commit. Without a caller pin,
  send the exact head just read. Distinguish an accepted operation from a completed merge.
  Use only the trusted GitCafe API origin and HTTPS, with HTTP allowed for a loopback test server.
  Refuse redirects and never fall back to an unpinned CLI merge.
- **TanStack Source** (row 3303, opt-in): recognizes `source.tanstack.com` remotes and `/@owner/repo/pull/<n>` /
  `/@owner/repo/issues/<n>` URLs (normalizing the web `@owner/repo` and `%40owner/repo` prefix to API `owner/repo`).
  Auth precedence follows the standard host order: Off → saved token → opt-in `SRC_TOKEN` → `src` CLI (`src auth status`
  / `src auth token`). Unconfigured hosts are omitted from `DEFAULT_FORGE_HOSTS` so nothing is probed until configured
  or opened from a matching remote. Uses `<origin>/api/v1` with manual same-origin `/api/v1/` redirect validation so
  bearer tokens never follow cross-origin redirects; supports pull-request read, create (including `private: true`),
  edit, review, line comments, reviewer requests, `merge`/`squash` with fail-closed `headSha` verification, checks,
  reopen, revert, discussion resolution, and numeric issue keys (`1`, `2`, …).
- **Cursor Origin** (row 3303, opt-in): recognizes `origin.cursor.com` Git remotes and
  `https://cursor.com/codebase/<owner>/<repo>/pull/<n>` web pull-request URLs. Auth precedence follows the standard
  host order: Off → saved token → opt-in `CURSOR_ORIGIN_TOKEN` → `origin` CLI (`origin auth status --json` /
  `origin auth token`). Unconfigured hosts are omitted from `DEFAULT_FORGE_HOSTS` so nothing is probed until configured
  or opened from a matching remote. Calls `https://api.cursor.com/v1/origin/repos/<owner>/<repo>/...` with
  `redirect: "error"` so tokens never follow redirects; supports pull-request read, create, edit, review, line
  comments, `merge`/`squash` with fail-closed `headSha` verification, checks, reopen, and discussion resolution.

Every provider returns the same `ForgePullRequest` shape and a `capabilities` list; an unavailable action is hidden and
explained, not faked.

## Verification boundary

Service tests use fake CLIs and local HTTP servers. Real runs: a local Forgejo server with `tea` and `fj` (row 3032).
Hosted-only services (Bitbucket Cloud, Azure DevOps, GitCafe, gitlab.com) need the owner's account; a stub run proves
the request shapes only.


## PR writing reference suggestions (row 3246)

Existing description, comment, inline comment and review fields offer repository-scoped
reference completion after explicit typing only. The form remains the single draft owner;
a shared textarea owns only ephemeral suggestions and caret state. It calls the public Git
service hook; the existing Host forge owner resolves the configured remote and authentication.
No account enumeration on mount, polling, retry, global user search or new persistence is added.
Remote workspace identities remain `workspaceIdentity?.trim() || workspacePath`; the existing
forge service refuses unsupported remote projects without treating their path as local.

GitHub, GitLab and Forgejo/Gitea support `@` repository collaborators/members and `#`
issues (GitHub/Forgejo issue results may include pull requests). GitLab also supports `!`
merge requests. Other forges and sigils remain ordinary text until a repository-scoped
adapter is supported. Each search reads one page of at most 20 entries, returns at most
10 validated suggestions and runs after a 250 ms debounce. Empty query tokens are not searched.
No autocomplete request can create, edit, review or post anything.

GitHub completion uses the existing GitHub credential and transport owner, including the
token saved and cleared by the GitHub UI; it creates no second token namespace. CLI auth
probes and completion commands exclude unselected credential environment overrides, and
inject only an explicitly admitted environment or saved token. A named Forgejo account
must match an exact-server tea login; absence refuses rather than choosing another account.
Fenced-code exclusion recognizes quoted containers and only closes a fence with a matching
delimiter of sufficient length followed by whitespace, never an info string or code text.
A closing delimiter must have the same quote-container depth as its opening fence;
deeper quote markers remain code content. Leaving a quoted container still ends that fence.

The active token at the caret is replaced in full, including its suffix when the caret is
inside it; a selection wholly inside the token is allowed. Surrounding text is preserved.
Arrow keys navigate; unmodified Enter selects an active result and never submits; Escape
closes and suppresses suggestions until another edit. Modified keys retain native behavior,
as do ordinary Enter, Tab, undo, paste and editing without an active result. Composition
suspends lookup and key interception; completion resumes after composition ends. Pointer
selection retains editor focus. The textarea keeps its label, multiline editing and a linked
accessible listbox with an active descendant.

Results are accepted only for the same service, project identity, field lifetime, draft,
query and caret/selection generation. Blur, composition, selection movement, edits and
owner changes invalidate pending work immediately, before debounce. Failure shows a local
English status and retains the draft; stale failures and successes are ignored. Selection
rechecks the live editor before inserting. Posting still requires the existing explicit
post/create/save/review confirmation action.

Intended Orvlet exclusions: email addresses, escaped sigils, Markdown headings (including
quoted/list headings), inline/fenced/indented code, Markdown images and link destinations,
and C# text do not start completion. These are Orvlet acceptance rules, beyond the pinned
comparator's token detector. Tests must mount production fields with service doubles and
exercise exclusions and editing behavior, rather than only testing the pure token detector.

R7 evidence: `docs/parity-workstreams/receipts/t3-updates-20261106/remaining/report.md`,
primary commits `e4ff5da0d344909de1d80eff73803d9924cd7aaa` and
`7bc2a40ced9094e2b5fd2f076e1bfeab734f8aed`; callsite/test snapshot
`b90e554e0a942605c4de2d4ff5d4654caf998e27`. This implementation is original;
no third-party source is copied or adapted, and existing licenses remain intact.
Synthetic service/DOM acceptance does not establish live forge or Electron acceptance.
The task-window read-only lease classifies `forgeReferenceSuggestions` alongside the other
forge reads, scoped to its leased project identity. This adds no write exemption and does not change command admission or lease order.

While an MR mutation and its follow-up detail refresh are pending, Edit entry and the
existing edit title/description fields are disabled. A newly typed edit must not be accepted
only to be overwritten by the prior action's refresh. This narrow guard does not disable
other forms: an independently opened reviewers form still survives the finishing edit.
After refresh completes, Edit uses the refreshed server title and description. Failed writes
retain the existing draft and re-enable editing through the existing pending-state owner.

When the forge reports capability `"restack"` (GitCafe), `ForgePullRequestPanel` exposes **Restack
stack…** for the active stack identifier (defaulting to the selected PR/layer number), offering a
non-destructive **Preview restack (dry run)** via `forgeRestackStack({ ..., dryRun: true })` and a
confirmed execute action calling `forgeRestackStack({ ..., dryRun: false })` followed by detail refresh.
