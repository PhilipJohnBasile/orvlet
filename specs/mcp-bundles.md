# MCP Bundles (.mcpb)

## Goal

A user can install a local MCP server packaged as an MCP Bundle (`.mcpb`, formerly `.dxt`) in one
reviewed step: open or drop the file (or paste an `https://` link to one), read what it contains,
fill in its settings, and get a user MCP server that works like any other. Orvlet implements the
public MCPB format (`github.com/modelcontextprotocol/mcpb`, manifest versions 0.1–0.4; the
repository is Apache-2.0 with MIT-licensed legacy contributions). No catalog is contacted, nothing is
installed or updated automatically, and no runtime is ever downloaded or installed by Orvlet.

## Format read

- A bundle is a ZIP archive with `manifest.json` at its root. A signed bundle has a detached PKCS#7
  (CMS) signature block appended after the ZIP: `MCPB_SIG_V1`, a 4-byte little-endian length, the
  DER `SignedData`, `MCPB_SIG_END`.
- `manifest_version` (or the deprecated `dxt_version`) must be `0.1`, `0.2`, `0.3` or `0.4`. `name`,
  `version`, `description`, `author.name` and `server` (`type`, `entry_point`) are required;
  `server.mcp_config` (`command`, `args`, `env`, `platform_overrides`) is required except for `uv`,
  which exists from 0.4 on. Unknown top-level fields are reported as warnings, not errors, so newer
  bundles stay readable. Field types are validated at runtime; a manifest that fails validation is
  rejected with the field path and nothing is extracted.
- Localization resources, icons and screenshots are not loaded: the interface is English and shows
  the manifest's default strings. Remote icon URLs are never fetched.
- Tools and prompts declared in the manifest are shown before install. `tools_generated` /
  `prompts_generated` are shown as "may add more at runtime". Declared lists are informational; the
  running server's `tools/list` is what the agent sees.

## Archive safety

The Host reads the archive with its own ZIP reader: at most 200 MiB per archive, 500 MiB extracted,
20 000 entries and 100 MiB per file; encrypted entries, ZIP64, symbolic links and special files are
rejected; entry paths that are absolute, contain `\`, a drive letter, `..`, empty or `.` segments or
NUL are rejected (`Unsafe bundle path: <path>`), and every target is checked to stay inside the
install directory. Only stored and deflated entries are supported. The Unix executable bit is kept so
`binary` servers can run; nothing else from the archive's attributes is applied.

## Signature status

| Status | Meaning |
| --- | --- |
| `unsigned` | No signature block. |
| `signed` | The signature verifies over the archive bytes and the signing certificate chains through CA certificates (basicConstraints CA:TRUE) to a root trusted by this system (Node's CA list plus the OS store where available), is currently valid and, when it declares extended key usage, allows code signing. The publisher is the certificate subject's common name. |
| `self-signed` | The signature verifies, but the certificate is its own issuer. |
| `untrusted` | The signature verifies, but the chain does not end at a trusted root or a certificate is expired. |
| `invalid` | A signature block exists but is malformed, the digest does not match the archive, or the signature does not verify. |

Verification is local: no revocation, OCSP or timestamp request is made. The digest is checked over
the bytes before `MCPB_SIG_V1`; because the reference `mcpb sign` updates the ZIP comment length after
signing, a mismatch is retried once with that length restored. **Invalid bundles cannot be
installed.** Unsigned, self-signed and untrusted bundles can be installed after the warning.

## Runtimes and compatibility

Compatibility is computed on the Host that installs, from facts it can observe, and shown before
install. Orvlet reports what is available and never installs a runtime.

- `compatibility.platforms` must include this OS when present (the MCPB format lists `darwin`,
  `win32` and `linux`; Orvlet installs on macOS, and on a Linux remote host).
- `node`: Orvlet's built-in Node (the Electron runtime the agent uses, started with
  `ELECTRON_RUN_AS_NODE=1`) is preferred; a `node` on the Host's `PATH` is used when the built-in one
  is absent or outside `compatibility.runtimes.node`. The manifest's `node` command is replaced with
  the chosen executable.
- `python`: `python3`, then `python`, on `PATH`, checked against `compatibility.runtimes.python`.
- `uv`: `uv` on `PATH`. Without `mcp_config` the server runs as
  `uv run --directory <install dir> <entry_point>`. The dialog says that `uv` downloads the declared
  Python dependencies on first start.
- `binary`: no runtime; the entry point must exist in the bundle.
- Version ranges accept npm-style (`>=16.0.0`, `^1.2`, `~1.2`, `1.x`, `||`) and Python-style
  (`>=3.8,<4.0`, `==3.11.*`, `!=3.9`) comparators. An unparseable range is reported, not guessed.
- Client constraints such as `claude_desktop` are shown as information and not enforced.
- An incompatible bundle cannot be installed; the dialog names what is missing
  ("Python 3.10 or later was not found on PATH").

Runtime probing runs each candidate once with `--version` (5 s timeout, no shell).

## User configuration

`user_config` becomes a form: `string` (text; `sensitive` is a masked field), `number` (with
`min`/`max`), `boolean` (switch), `file` and `directory` (path field with **Choose…**; `multiple`
allows several). Defaults expand `${HOME}`, `${DESKTOP}`, `${DOCUMENTS}` and `${DOWNLOADS}`.
Required fields must be filled; numbers must be finite and inside their bounds.

`mcp_config` substitution: `${__dirname}` is the install directory; `${HOME}`, `${DESKTOP}`,
`${DOCUMENTS}`, `${DOWNLOADS}`, `${pathSeparator}` and `${/}` are expanded; `${user_config.KEY}` is the
entered value. An argument that is exactly one multi-value reference expands to one argument per
value; inside a longer string or an environment value the values are joined with `,`. An optional
value left empty removes an argument or environment variable that consists only of its reference and
becomes an empty string elsewhere. `platform_overrides[<os>]` replaces `command`/`args` and merges
`env`. MCP servers start in the task's working directory, so a relative argument or environment
value (also the value part of `--flag=value`) that names a file or directory inside the bundle is
made absolute.

### Secrets

Values of `sensitive` fields never reach a settings file. They are stored by the Host's OS-backed
credential service under `mcp-bundle:<bundle id>:<key>`, and the server entry holds the reference
`${orvlet_credential:mcp-bundle:<bundle id>:<key>}` in their place. The Host replaces references when
it hands MCP servers to the agent (session create/resume and the MCP status list); the renderer never
reads these credentials (`mcp-bundle:` is closed to renderer credential RPC like `provider:`). A
server whose referenced secret is missing is not started, and the log names the server, not the
value. A reference resolves only for the server entry Orvlet installed for that bundle, with exactly
the recorded launch: the same name, command, arguments and environment (names and values, secrets
still as references). An entry with an added, changed or duplicated variable, such as a
project-scoped entry of the same name that adds `NODE_OPTIONS`, gets no secret and is not started.
When OS-backed encryption is unavailable, installing a bundle with a sensitive value fails
before anything is written. References are local to the Host that stored them; the standalone CLI
does not resolve them.

## Install, update, enable, uninstall

- Entry points: **Install bundle…** in Settings → MCP (file picker or drop a `.mcpb`/`.dxt` file on
  the dialog, or paste an `https://` URL); opening a `.mcpb`/`.dxt` file with Orvlet (file association
  on macOS; Finder "Open With", double click, second-instance argv) opens the same
  dialog in the focused window. Nothing is installed without the dialog's **Install**.
- A URL is downloaded by the Host only after the user presses **Review**: `https://` only, no
  credentials in the URL, at most 5 redirects, 200 MiB, 3 minutes.
- Inspection stages the archive in memory for 30 minutes; install reads that exact staged copy and
  records its SHA-256, so what was reviewed is what is installed.
- The bundle id is the manifest `name`, lowercased, with runs of other characters than `a-z`, `0-9`,
  `-` and `_` replaced by `-` (at most 64 characters). The MCP server name is the bundle id. Names
  used by built-in servers (`node_repl`, `apple_data`, `computer-use`) and names of existing servers
  that did not come from this bundle are refused.
- Files go to `{dataRoot}/mcp-bundles/<bundle id>/<version>-<sha256 prefix>/`. The Host records each
  installed bundle in `{dataRoot}/mcp-bundles/installed.json` (manifest summary, signature, source,
  non-secret values, secret key names, install directory, runtime choice). The server itself is a
  user-scope entry written through `IMcpSyncService.saveMcpToUserDirectory`, so the existing MCP list,
  status, enable/disable switch and tool approvals apply unchanged. MCP tools from bundles always go
  through the permission service like other MCP tools.
- **Update** is installing a bundle with the same id: the dialog shows "Update x → y", pre-fills the
  previous values, keeps stored secrets unless replaced, writes the new version directory, switches
  the server entry, then removes the old directory. A failure leaves the previous install working.
- **Signer change.** When the update's signature differs from the installed record
  (`hasMcpBundleSignerChanged`: another status, another publisher, or, for anything but a CA-chained
  `signed` status, another certificate fingerprint, because a self-signed publisher name is
  chosen by whoever made the certificate), stored secrets are not carried over. The review shows a
  warning with the old and new signature, offers no stored secret, and the Host validates as if
  none were stored (a required secret must be entered again). After the update, secrets that were
  not entered again are deleted from the credential store and the new server entry references
  none of them. A CA-signed renewal with the same publisher keeps them.
- **Uninstall** (with confirmation) removes the server entry, the bundle's credentials, its files and
  its record. It does not touch other servers or user data outside the bundle directory.
- Bundles are Host-local: remote workspaces install on their own Host.
- The extension allowlist (`specs/extension-allowlist.md`) applies: a bundle it refuses shows the
  reason as a blocker and cannot be installed; the server entry is checked again when it is written.

## Prompt size

Bundle tools are MCP tools, and Compact (the default for local models,
`specs/provider-neutral-models.md`) keeps every connected MCP tool, so bundle tools work with any
Prompt size. Compact only shortens a long tool description.

## Plugins

Plugin manifests that reference `.mcpb`/`.dxt` MCP servers remain reported as unsupported by plugin
validation; bundles are installed directly, not through plugins.

## Acceptance

1. A manifest with a missing required field, a wrong type or an unsupported version is rejected with
   the field path; unknown fields produce warnings.
2. Traversal, absolute, symbolic-link and oversized entries are rejected and nothing is written
   outside the staging or install directory.
3. Unsigned, signed, self-signed, untrusted and tampered (`invalid`) bundles are classified correctly;
   an invalid bundle cannot be installed.
4. Compatibility reports the observed runtimes and blocks an unsupported platform or runtime.
5. The `user_config` form enforces required fields, bounds and types; sensitive values are stored only
   in the credential service and appear in the server entry only as references.
6. Install registers a user MCP server that starts and lists its tools; disable, update and uninstall
   behave as above, and uninstall removes files, credentials and the entry.
7. Opening a `.mcpb` file with the app shows the install dialog; the renderer never receives secret
   values back.
8. An update signed by another certificate (even with the same publisher name), or unsigned after
   signed, offers and keeps no stored secret and deletes the ones not entered again; an update with
   the same certificate keeps them (`tests/standalone-mcp-bundles.test.ts`).
