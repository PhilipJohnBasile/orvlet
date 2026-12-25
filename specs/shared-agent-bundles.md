# Shared agent definitions with per-user credentials (row 1506, re-scoped)

## Goal

People who work together can publish, discover and install the same versioned agent definitions
without a hosted workspace service or accounts. A definition travels as a signed file, optionally
through a **shared catalog folder** the users already share (a network volume, a synced folder, a
Git working copy). Each person who installs an agent keeps their own tool credentials on their own
Mac: a bundle declares which MCP servers and credential *names* the agent needs, never their
values. The original row's workspace roles, feedback and suspension become catalog roles signed by
Ed25519 keys, signed feedback files and signed suspension records.

Orvlet runs no exchange service and contacts no host for this feature. Signing means "unchanged
since the holder of this key signed it", not that Orvlet reviewed the agent.

## Surface and storage

- `orvlet agents` (`apps/orvlet-cli/packages/cli/src/agents-command.ts`, engine in
  `src/agent-bundles/`). The installed definition is an ordinary Markdown agent profile in the user
  agents folder (`<storage root>/agents/<name>.md`, `specs/agent-profiles.md`), so the CLI and the
  desktop app both offer it as `custom:<name>`; nothing else in the runtime changes.
- `<storage root>` is `ORVLET_STORAGE_DIR` or `~/.orvlet`. Bundle state lives in
  `<storage root>/agent-bundles/v1/` (0700; files 0600, written atomically):
  - `identity.json`: this user's Ed25519 key pair. The private key is stored only encrypted with the
    Keychain-keyed credential cipher (`specs/mcp-oauth-storage.md`); without OS credential storage,
    creating an identity fails closed and nothing is signed.
  - `installed.json`: one record per installed agent (name, version, publisher fingerprint,
    manifest digest, catalog folder or `null`, the catalog owner's fingerprint, the last catalog
    sequence seen, the installed file's SHA-256, `active` or `suspended`).
  - `trusted.json`: publisher fingerprints the user accepted for direct file imports and the owner
    fingerprint pinned for each catalog folder.
  - `suspended/<name>.md`: the profile of a suspended agent, out of the folder the runtime loads.

## Identity

`orvlet agents identity [--json]` creates the key pair on first use and prints the fingerprint (the
first 16 bytes of SHA-256 of the SPKI DER public key, colon-separated hex, the format of
`specs/plugin-bundles.md`) and the base64 public key, which a catalog owner needs to add a member.

## Bundle format (`.orvletagent`)

A UTF-8 JSON file `{ format: "orvlet-agent-bundle", version: 1, manifest, signature }`.

- `manifest`: `{ name, version, description, createdAt, profile, toolScope, requires }`.
  - `name` matches `^[A-Za-z0-9_-]{1,64}$`; `version` is `MAJOR.MINOR.PATCH`.
  - `profile` is the agent's Markdown text exactly as it will be installed.
  - `toolScope` is what the profile declares, recomputed by the parser on import (a manifest that
    disagrees with its own profile is refused): `tools`, `disallowedTools`, `mcpServers`,
    `permissionMode`, `defaultPermissionMode`, `skills`.
  - `requires.mcpServers`: for each server the profile names, a template `{ name, type: "stdio" |
    "http" | "sse", command?, args?, url?, credentials: [{ kind: "env" | "header", name }] }` taken
    from the packer's MCP configuration (`specs/headless-cli.md`, "MCP configuration") with every
    environment and header value removed.
- `signature`: `{ algorithm: "ed25519", publicKey, fingerprint, manifestDigest, signature, signedAt }`
  where `manifestDigest` is the SHA-256 of the manifest serialized with sorted keys and the
  signature covers `orvlet-agent-bundle:v1:<manifestDigest>`. Changing any manifest byte, or
  swapping the key, breaks verification.

### Packing

`orvlet agents pack <name> --version X.Y.Z [--out file]` reads the user's agent profile (user
folder, then the `--cwd` project's `.orvlet/agents`), parses it with the runtime's profile parser
and refuses a profile that does not parse. It then refuses the pack when any credential could
travel:

- any value of an environment variable or header of the packer's configured MCP servers (all of
  them, not only the required ones) occurs anywhere in the manifest; or
- the secret scan (`redactSecretText`) finds a secret-like value in the profile, a command, an
  argument or a URL.

The message names the field, never the value. A server the profile names but the packer has not
configured is refused ("configure it first"), so every requirement has a real template.

## Shared catalog folder

`orvlet agents catalog init <dir> [--title T]` makes `<dir>/orvlet-agent-catalog.json`, a signed
document `{ format: "orvlet-agent-catalog", version: 1, manifest: { title, owner, members, sequence,
updatedAt }, signature }`; the initializer becomes the owner. Members are `{ fingerprint,
publicKey, role: "owner" | "publisher", label }`.

Roles:

| Role      | Who                                  | May                                                                   |
| --------- | ------------------------------------ | --------------------------------------------------------------------- |
| owner     | the key that signed the catalog      | add and remove members; publish; suspend or reinstate any agent       |
| publisher | a member with role `publisher`       | publish new names; publish new versions and suspend names they own   |
| reader    | anyone who can read the folder       | discover, install, send signed feedback                               |

- `catalog add-member <dir> --public-key <base64> --role publisher [--label L]` and `catalog
  remove-member <dir> <fingerprint>` (owner only) rewrite the catalog with `sequence + 1`.
- `publish <dir> <bundle>`: the bundle must verify and its signer must be a member. The first
  publisher of a name owns it: later versions must come from that key or the owner, and the
  version must be greater than every published version. "First" is the earliest signature among
  the name's valid versions, so a member who plants a file directly in the folder cannot take over a
  name that already has versions. The file is written to
  `<dir>/agents/<name>/<version>.orvletagent` with exclusive creation.
- `suspend <dir> <name> [--version V] --reason R` and `reinstate <dir> <name> [--version V]` write
  `<dir>/agents/<name>/status.json`, signed by the owner or the name's publisher, with its own
  increasing `sequence`; a suspension without `--version` covers every version.
- `discover <dir> [--json]` verifies everything and lists each agent: latest valid version,
  description, publisher label, fingerprint and role, tool scope, required servers and credential
  names, suspension, and feedback counts. A file that does not verify, is signed by a non-member,
  hijacks a name or repeats a version is listed as rejected with its reason and never offered.

**Pinning.** The first `discover` or `install --catalog` of a folder needs `--owner
<fingerprint>` matching the catalog's owner (the user gets it from the owner out of band); it is
then pinned in `trusted.json`. A catalog whose owner key changes, or whose sequence goes backwards
for an installed agent, is refused ("the catalog was replaced or rolled back").

## Installing

`orvlet agents install <bundle-file> [--trust <fingerprint>]` or `orvlet agents install --catalog
<dir> <name> [--version V] [--owner <fingerprint>]`:

- verifies the bundle; a direct file from an unknown publisher needs `--trust` with exactly its
  fingerprint (then remembered); a catalog install needs the pinned owner and a member signer;
- refuses a suspended version and a rejected catalog entry;
- never overwrites a profile it did not install: an existing `<name>.md` without an install
  record, or one installed from another publisher, is refused;
- writes the profile, records it, and prints the tool scope and each required server with whether
  this Mac has it configured with every credential name (never the values).

## Per-user credentials

- `orvlet agents credentials <name> [--json]` shows each required server: missing, configured with
  a different command or URL ("differs from the bundle"), configured with missing credential names,
  or ready.
- `orvlet agents bind <name> <server> [--env KEY=VALUE]... [--header "Name: value"]...` writes that
  server to the user's own MCP configuration (`~/.orvlet/cli/config.json`, 0600, through the same
  writer and schema validation as `orvlet mcp add`) from the bundle template plus the values given
  here. Every declared credential name must be supplied; names the bundle did not declare are
  refused (a bundle cannot be used to smuggle settings). An existing server of that name with a
  different command or URL is refused unless `--replace`.
- Credentials never enter the bundle, the catalog, feedback or `installed.json`; `list`,
  `credentials` and `bind` print names only.

## Updates, suspension and removal

- `orvlet agents list [--json]` lists installed agents with version, publisher, state, credential
  readiness and whether the installed file was edited locally.
- `orvlet agents check [--json]` re-reads each install's catalog and reports per agent: `current`,
  `update available` (with the new version and whether its tool scope or required servers widen),
  `suspended` (with the reason), `publisher removed` (the signer is no longer a member, treated as
  suspended), `catalog unavailable` or `catalog replaced`. It changes nothing.
- `orvlet agents update [<name>...] [--accept-scope]` applies the check: a suspended agent's
  profile moves to `suspended/` so no new task can use it; a reinstated one moves back; a newer
  version is installed after verification, but one whose tool scope or required servers widen
  needs `--accept-scope`. A profile the user edited locally is not replaced (reported).
- A direct-file install is updated by installing a newer bundle file from the same publisher; a
  bundle with a lower or equal version is refused.
- `orvlet agents remove <name>` deletes the installed profile when it still has the recorded
  SHA-256 (an edited file is kept and only the record is forgotten) and forgets the record.
  Credentials stay in the user's MCP configuration until removed with `orvlet mcp remove`.

## Feedback

`orvlet agents feedback <name> --rating up|down [--message M]` (catalog installs) writes
`<catalog>/feedback/<name>/<time>-<fingerprint prefix>.json`, signed by the user's key, with the
installed version. The message passes `redactSecretText` and is at most 2,000 characters.
`orvlet agents feedback list --catalog <dir> <name> [--owner <fingerprint>] [--json]` (pinned owner
as for `discover`) verifies each file and lists rating,
version, signer fingerprint (and label when a member) and message; unsigned or changed files are
skipped and counted.

## Failure semantics

Exit codes: 0 success, 1 input or verification error, 3 refused by a rule (untrusted key,
non-member, suspended, credential would travel, overwrite). Nothing is written on a refused
command. All reads of catalog files are bounded (bundle 1 MiB, catalog and status 256 KiB,
feedback 16 KiB; at most 500 versions per name and 2,000 feedback files read).

## Non-goals

A hosted directory, accounts, single sign-on, syncing the catalog folder (the user's own file
sharing does that), remote revocation of copies already installed on a Mac that never runs
`check`, and enforcing tool scope beyond what agent profiles already enforce.

## Acceptance

- Built-CLI test (`apps/orvlet-cli/packages/cli/test/agents-command.row1506.test.ts`, three
  isolated HOMEs and a temporary catalog folder): owner A and publisher P; P packs an agent that
  needs a stdio MCP server with an environment credential; packing refuses a credential value in
  the profile; publish, rejected non-member publish, name hijack and version replay; readers B and
  C pin the owner, install, bind different credentials; neither credential occurs in any catalog,
  bundle or record byte; a tampered bundle and a swapped key are refused; v1.1.0 with a wider tool
  scope is reported and needs `--accept-scope`; a suspension moves the profile out and a
  reinstatement restores it; removing P from the catalog is reported as publisher removed; signed
  feedback is listed and a forged one skipped.
- Real local model (`scripts/verify-agent-bundles-real-model.mjs`): B and C each run the installed
  agent with `orvlet -p --agent-profile custom:<name>` against a real GGUF; each run's MCP server
  receives that user's own credential (seen as its SHA-256 in the fixture server's log) and the
  answer reports that user's data.
- Tool approval is never part of a bundle. A headless `-p` run asks nothing, so these runs approve
  with `--mode yolo` given by the user for that run (the profile offers only the ticket tool); in
  the app the user approves the call as for any MCP tool.
