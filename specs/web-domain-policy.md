# Web domain policy: allow and block lists for WebFetch, WebSearch and Browser Use

## Goal

The user decides which web domains the agent may open (`WebFetch`, Browser Use navigation) and which
domains `WebSearch` may return, globally and per project, independent of what the model asks for.
The policy only ever restricts: it never allows a request that approvals, the WebFetch egress guard
or the command sandbox would refuse, and it never widens a per-call `allowed_domains` filter the
model sent.

## Files

| Scope | File |
| --- | --- |
| Global | `~/.orvlet/cli/web-domains.json` |
| Project | `<project folder>/.orvlet/web-domains.json` (the task's main folder) |

```json
{ "version": 1, "allowedDomains": ["example.com", "*.docs.example.org"], "blockedDomains": ["ads.example.com"] }
```

- Both keys are optional lists of patterns; unknown keys are refused (a typo must not silently
  switch a list off). At most 500 patterns per list, each at most 253 characters.
- A missing file means no list for that scope. A file that exists but cannot be read or parsed, or
  that holds an invalid pattern, **fails closed**: every WebFetch, WebSearch and Browser Use
  navigation is refused with `Web domain policy file <path> is invalid: <reason>. Fix or remove it.`
- A project file needs no folder trust: it can only narrow what the agent reaches.
- The files are read when a tool runs (no cache), so an edit applies to the next call.
- `orvlet web-domains` edits them (below); they are ordinary JSON the user may edit by hand.

## Patterns and matching (`@orvlet/shared/web-domain-policy`, pure)

- A pattern is a host name, optionally prefixed by `*.`, or an IP address. Input is trimmed and
  lower-cased; a scheme, user information, port, path and one trailing dot are removed
  (`https://Example.COM:443/x` → `example.com`). Internationalized names are converted to their
  ASCII (punycode) form with the WHATWG URL parser (`bücher.de` → `xn--bcher-kva.de`), so a list
  written in either form matches both.
- `example.com` matches `example.com` and every subdomain (`a.b.example.com`), on a label boundary:
  `badexample.com` and `example.com.evil.net` do not match.
- `*.example.com` matches subdomains only, not `example.com` itself.
- An IP pattern (`203.0.113.7`, `[2001:db8::1]` or `2001:db8::1`) is normalized by the URL parser
  and matches only that exact address.
- Refused patterns: empty, whitespace inside, a bare `*`, `*` anywhere other than a leading `*.`,
  and anything the URL parser does not accept as a host. A single label (`localhost`) is accepted.
- A request URL's host is read with the WHATWG URL parser, which also normalizes IPv4 written in
  decimal, octal, hexadecimal or short forms (`http://2130706433/`, `http://0x7f.1/`) to dotted
  form, removes user information (`https://allowed.com@evil.net/` is `evil.net`) and converts IDN
  to punycode. A trailing dot is removed. Non-`http(s)` URLs are not web requests and are left to
  the tool's own rules.

## Decision

For one URL, with the global and project lists:

1. **Block wins.** If any block list (global or project) matches the host, the request is refused:
   `Blocked by the <global|project> web domain policy: <host> matches "<pattern>".`
2. **Every allow list must admit it.** For each scope whose allow list is non-empty, the host must
   match one of its patterns; otherwise: `Not allowed by the <scope> web domain policy: <host> is
   not in allowedDomains.` A project allow list therefore narrows a global one and never widens it.
3. **IP literals.** When any list is configured, a host that is an IP address is refused unless an
   allow list names that exact address; a block list of domain names cannot be sidestepped by
   typing the server's address. With no lists at all the policy does nothing.
4. Otherwise the policy allows the request; the tool's usual approvals and egress checks still run.
5. **Restricted profile.** While the restricted profile is on (`specs/restricted-profile.md`), the
   loader adds an exclusive `restricted` layer whose allow list is the active web exceptions: a host
   it does not name is refused even when the list is empty (`Blocked by the restricted profile: <host>
   has no web exception…`), and a URL carrying user information, a credential-named query parameter
   or a key/token-looking value is refused even on an excepted host. Block lists of the other scopes
   still apply first.

## Where it applies

- **WebFetch.** Before the cache is read and before every request, including each same-host
  redirect hop the tool follows itself. A refused URL fails the tool call with the message above
  (no request is made). A cross-host redirect is returned to the model as today; the follow-up
  WebFetch is checked like any other call. `finalUrl` is therefore always a URL the policy allowed.
- **WebSearch.** Results (and the source links) whose host the policy refuses are removed before
  the model sees them, for configured backends and provider search alike. The model's own
  `allowed_domains`/`blocked_domains` still apply on top. When the policy removed anything, the
  model-visible text says `N results were removed by the web domain policy.` With an active policy
  the provider's written search summary is dropped (it can quote a refused page); only the allowed
  links are returned. Provider search and Tavily/Exa also receive the policy's lists as request
  parameters where the model gave none, so fewer results are wasted; the local filter is the
  authority. The request to the search backend itself is not governed by the policy (the user
  chose that backend).
- **Browser Use.** The node_repl browser broker refuses a `navigate` command whose URL the policy
  refuses, before the command reaches the browser, using the lists of the task's project
  (recorded from the task's workspace when its `js` call is admitted; a task without a recorded
  project uses the global list only). After any command, if the page the result reports (after a
  redirect, a click, back or forward) is on a refused host, the call fails with the policy message
  and the result is not returned; when the agent itself moved the tab there (`navigate`, `back`,
  `forward`) the broker also sends that tab to `about:blank`. A tab the user shared is never
  navigated away by the policy; the call just fails.
- **Not covered.** Shell commands (`curl` in Bash) are governed by the command sandbox network
  allowlist (`specs/command-sandbox.md`), MCP servers by their own configuration, and the user's
  own embedded browser pane by the user.

## `orvlet web-domains`

```
orvlet web-domains list [--json] [--cwd <dir>]
orvlet web-domains allow <pattern>... [--project] [--cwd <dir>]
orvlet web-domains block <pattern>... [--project] [--cwd <dir>]
orvlet web-domains remove <pattern>... [--project] [--cwd <dir>]
orvlet web-domains check <url> [--cwd <dir>]
```

- Without `--project` the global file is edited; with it, `<cwd>/.orvlet/web-domains.json`.
- Patterns are validated and stored normalized; duplicates are ignored. `remove` removes the
  pattern from both lists of that scope. Writes are atomic and keep other keys; an invalid existing
  file is not changed (the command reports it and exits 1).
- `check` prints `allowed` or the refusal message for a URL with the lists that apply in `--cwd`,
  exit 0 when allowed and 1 when refused.
- A light command: no agent runtime, provider setup, storage or network.
- `orvlet web-domains seen-urls on|off|default [--project]` sets `fetchOnlySeenUrls` (below);
  `--project off` is refused (a project file can only narrow). `list` shows the setting, and every
  list edit keeps it.

## Fetch only seen URLs

Ledger row 1659 (design idea from the Claude Platform's Managed Agents `web_fetch` limit, no code
copied). An optional policy that lets WebFetch open only addresses that literally appeared earlier
in the task, as a guard against links an injected instruction asks the model to build.

- Key `fetchOnlySeenUrls` (boolean) in either policy file. "Seen" is the exact-address provenance
  of `specs/url-provenance-admission.md`: the user's messages and task input, Read/Grep/Glob results
  (under that spec's writing-tool rule) and earlier WebFetch/WebSearch results, or an address the user
  approved once in this task. Model text, tool inputs and command output never count.
- **On** when the global or the project file says `true`. Otherwise it is on by default for an
  **unattended run**, one whose permission broker cannot ask anyone (`orvlet -p` headless runs, a
  run without an approval client: `PermissionBrokerPort.unattended`), unless the global file says
  `false`. A project file's `false` has no effect.
- With the policy on, a WebFetch address that was not seen is refused with
  `URL not seen in this task: <url>` and an explanation, in every mode including Full access:
  - unattended: refused in the permission flow before anything runs (`ruleId:
    web_fetch.seen_urls_only`), with "This run cannot ask for approval, so the address was not
    fetched." No request is made and nothing retries it;
  - interactive: the refusal is an approval with the same text, offering Allow once and Deny like
    the provenance prompt; Allow once records the exact address, so it counts as seen for the rest of
    the task (the same address again runs without asking, another address asks again).
- The WebFetch handler checks again when a file turns the policy on (`webfetch_url_not_seen`), so
  no path reaches the network with an unseen address. It applies alongside the domain lists, the
  egress guard and the existing provenance prompt; with the policy off, the provenance prompt of
  `specs/url-provenance-admission.md` is unchanged. Redirects a fetched page sends follow the
  existing redirect rules. WebSearch and Browser Use are not changed by this key.
- No desktop setting yet: the key is set with `orvlet web-domains seen-urls` or by editing the file.

## Verification

- `tests/web-domain-policy.test.ts`: pattern normalization (scheme, port, path, trailing dot,
  IDN/punycode, IP forms), subdomain and label-boundary matching, `*.` semantics, block wins across
  scopes, allow lists intersect, IP-literal refusal (decimal/hex/octal IPv4, IPv6, user-info
  tricks), invalid files fail closed; WebFetch against a fake server on 127.0.0.1 through a fake
  HTTP client port (refused before any request, cache not consulted, redirect hop refused);
  WebSearch filtering for a backend and for provider results; the browser broker refusing a
  navigation and blanking a tab that redirected to a blocked host; `orvlet web-domains`
  allow/block/remove/list/check in a scratch HOME.
- `apps/orvlet-cli/packages/bootstrap/test/web-fetch-seen-urls-row1659.test.ts` (row 1659): a real
  app with a scripted loopback model and a loopback web server behind the HTTP client port. Headless
  (deny broker, no file): the user's address is fetched, a model-built address with data in its query
  is refused with `URL not seen in this task` and never reaches the server; the global file's
  `false` turns that default off; interactive with the project file's `true`: one prompt with the
  same text, Allow once fetches exactly that address and the same address again does not ask; without
  the policy the existing provenance prompt applies and a denied address sends nothing.
