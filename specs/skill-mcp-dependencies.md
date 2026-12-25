# Skill-declared MCP dependencies

## Declaration and compatibility

An installed skill can declare MCP servers in a bounded sidecar. Opening its
detail in Settings → Skills reads the declaration on that workspace's Host;
discovery, inspection and installation do not connect to servers, run commands,
download packages, grant tool permissions or alter skill enablement.

- Native: `agents/orvlet.yaml`, `dependencies.tools[]`, with `type: mcp`,
  `value` (server name), optional `description`, and either `transport: stdio`
  plus literal `command`/`args`/optional `env`, or `transport: streamable_http`
  or `sse` plus `url`/optional `headers`.
- Compatibility: when the native file is absent, `agents/openai.yaml` supports
  the documented `dependencies.tools[]` MCP fields (`type`, `value`,
  `description`, `transport: streamable_http`, `url`). This shape is confirmed
  by the [official skill guide](https://developers.openai.com/plugins/build/skills)
  and the [Codex sidecar reference](https://github.com/openai/codex/blob/main/codex-rs/skills/src/assets/samples/skill-creator/references/openai_yaml.md).
  Native stdio/environment/header extensions are not claimed as OpenAI format
  compatibility. Unknown transports and unsupported declarations are displayed
  as unsupported, never inferred from skill prose or replaced with guessed commands.

The native sidecar takes precedence even when invalid; invalid native metadata
does not silently fall back to another source. Only installed skills resolved
by the existing skill inventory's stable id are eligible. Sidecars must resolve
within that skill directory, be regular files, and remain within 64 KiB and 32
dependencies. YAML aliases are bounded. Names, fields, argv and mappings have
runtime-validated size/type limits. Parsing errors do not hide the skill.
Sidecars are opened without waiting on a FIFO, and file identity/size/timestamps
are checked after reading. These checks and install-time rereads detect observed
replacement; they do not claim atomic exclusion of arbitrary external writers.

## Review and installation

The skill detail lists dependencies, source file/format, declared launch or URL,
and configured/disabled/name-conflict state from the owning Host's existing MCP
configuration inventory. Configuration is not presented as successful runtime
connection. A dependency opens an explicit review of its immutable declaration,
destination Host/workspace and user or workspace scope. Literal argv elements
are preserved; the flow does not round-trip through a space-split command field.
Local contexts offer user or workspace scope. Remote contexts offer workspace
scope and keep that canonical identity when opening MCP settings; the existing
local User settings option must never be mistaken for a remote Host's user scope.
Dedicated Skills/MCP Settings sections honor the existing navigation intent's
scope key, just as the general plugin section does.

**Install disabled** is the commit action. It creates one disabled MCP entry
through the existing MCP configuration owner and extension allowlist. It does
not overwrite a same-name entry, enable a server, connect, install a package
runtime, infer credentials or add a tool approval. Existing configurations and
unrelated user settings are preserved. Cancellation performs no write.
When an existing scope uses the fallback `.agents/mcp.json` inventory, creating
its first Orvlet entry carries that effective inventory into the Orvlet config
without deleting the source file, so source precedence does not hide servers.

The Host re-resolves the skill and its sidecar fingerprint immediately before
admission. Removed skills, edited/replaced declarations, changed Host targets,
invalid inputs and unsupported entries refuse installation and require a fresh
review. The write is create-only under the destination configuration lock, so
concurrent reviews cannot overwrite the first accepted entry. The current
declaration is rechecked inside admission. External editors that ignore the
configuration lock remain outside atomic concurrency guarantees.

After persistence the user can open existing **Settings → MCP** to edit,
enable, approve a project declaration and connect it through the existing agent
runtime. The existing folder-trust, launch-fingerprint approval, extension
allowlist, OAuth and tool-call permission boundaries remain authoritative.
Installation never grants those approvals. Missing executables or credentials
remain runtime failures to resolve through those controls.

## When a skill is used

When the model loads a skill with the `Skill` tool (or the user forces one with `/skill`), the
agent runtime resolves that skill's declared MCP dependencies and activates what is already there:

- The Skill tool reads the same sidecar (native `agents/orvlet.yaml` first, even when invalid, else
  `agents/openai.yaml`) from the loaded skill's directory: a regular file (a link must resolve inside
  the skill directory), at most 64 KiB, parsed as YAML. Only `dependencies.tools[]` entries with
  `type: mcp` and a `value` of 1–64 letters, digits, dots, underscores or hyphens count, at most 32.
  Nothing else in the declaration is used here: no command is run, no URL is contacted and nothing is
  written. A sidecar that cannot be read or parsed contributes no dependency.
- The tool result ends with `<skill_mcp_dependencies servers="a,b" source="agents/orvlet.yaml"/>`
  and a note: the servers' tools are available in this task when those servers are connected; when
  one is missing, the model tells the user the skill needs it and that they can review and install it
  from Settings → Skills (the skill's details, **Install disabled**) and enable it in Settings → MCP.
  The model is told not to configure servers itself.
- **Activation.** While tool search defers MCP tools (`specs/provider-neutral-models.md`, "Tool
  search"), the deferred tools of every declared server that is connected in the task
  (`mcp__<server>__*`, with the server name sanitized like MCP tool names) are loaded from the next
  step on, exactly as if ToolSearch had loaded them: the loaded set is derived from the transcript
  (the marker in the Skill result), so it survives resume and replay. Only a marker after the
  Skill result's last `</skill_content>` counts, that is the one the tool appends from the sidecar;
  a marker written in the skill's body (untrusted text) activates nothing. Without tool search the
  connected servers' tools are already offered. Activation only offers tools: every call still goes
  through the offered-tool gate, hooks and approvals, and a server that is not configured, disabled,
  unapproved or failing stays unavailable until the user acts in Settings.

## Owners and stale results

`ISkillsService` owns discovery and reads declaration snapshots.
`IMcpSyncService` owns accepted MCP configuration writes, with an injected skill
read port for admission. The renderer hook holds only the current detail/review
projection; service identity plus `workspaceIdentity?.trim() || workspacePath`
and skill id scope it. Late replies after selection, Host change or unmount
cannot install or announce success in another scope. Duplicate clicks share no
second install admission. Main gains no skill or task state.

MCP persistence errors propagate to callers. The shared MCP store must not
update its configured projection after a failed write, and UI callers must
present the error without unhandled rejections. No metadata/config values,
credentials or private paths are added to logs.

## Acceptance

- Real installed skills and sidecar files: native and compatible declarations,
  exact argv including spaces, invalid YAML/types/limits, native precedence,
  symlink escape, unknown transports, removed/changed source and same-path Hosts.
- Real MCP configuration writes: disabled persistence, unrelated-key retention,
  create-only collisions/concurrent installation, allowlist denial, malformed
  config/write failures and no process/network before explicit enable.
- Actual Skills controls → Host review/install → disk readback → existing MCP
  controls → explicit enable/project approval → real MCP handshake/tool list in
  an isolated source app. No model or user-profile mutation qualifies this gate.
- Focused renderer stale/duplicate/unmount cases and existing persistence caller
  failures. Scoped checks and the source runtime receipt remain distinct from
  a signed release or live SSH acceptance.

Qualified on 2026-09-27:

- Ten focused real-filesystem service tests passed: inventory/compatible HTTP
  declarations, exact native argv, unsupported/oversized inputs, native precedence,
  dangling/escaping sidecars, invalid UTF-8, FIFO refusal, disabled writes,
  fallback preservation, two service-owner create-only admission, stale source,
  allowlist/config/write failure and isolated user-scope persistence.
- Nine renderer/related tests passed: three dependency hook/review cases, five
  existing MCP persistence cases and the existing project approval projection case.
  These cover same-path Host identities, late replies, duplicate admission,
  unmount, cancellation, failed writes and successful writes followed by failed
  projection reload. Scoped services/UI typechecks, scoped lint and owned-path
  diff checks passed. Root's full integration typecheck also passed.
- Actual source Electron acceptance passed all five groups through the existing
  services and real local MCP protocol peer. The run qualified visible review
  and cancellation, conflict display, stale declaration rejection, disabled exact
  disk persistence, workspace-preserving Settings navigation, explicit enable
  remaining blocked until project launch approval, and a real initialize/tools
  list exchange displayed by the MCP inspector. It used a pretrusted disposable
  workspace, no model request and no external network. Receipt:
  `$TMPDIR/orvlet-acp-test-Jb5WNs/receipt.json`.
  The first run stopped after three passed groups on a fixture assertion that
  expected `enabled: true`; the existing writer correctly removes the false
  override when enabling. The final fixture checks exact enabled configuration
  and the visible switch while retaining the explicit `enabled: false` install
  gate. This was a fixture correction, not a change to enable semantics.

Skill use: `apps/orvlet-cli/packages/core/test/skill-mcp-dependency-activation.test.ts` covers the
sidecar reader (native precedence, compatible format, limits, links out of the skill directory, bad
names), the Skill tool result marker and note, and loading of the declared servers' deferred tools
from the transcript (other servers stay deferred).

Commands: `node --import tsx --test packages/services/test/skillMcpDependencies.test.ts`;
`TSX_TSCONFIG_PATH=packages/ui/tsconfig.json node --import tsx --test packages/ui/test/skillMcpDependencies.test.ts packages/ui/test/mcpSettingsPersistence.test.ts packages/ui/test/projectMcpApprovalRows.test.ts`;
`node --import tsx scripts/verify-skill-mcp-dependencies-ui.mjs`.
Focused logs are `/tmp/orvlet-skill-mcp-services-final.log` and
`/tmp/orvlet-skill-mcp-ui-final.log`. This does not qualify a signed release,
live SSH installation, or a third-party HTTP/OAuth server connection. The actual
runtime peer is a real local test server, not a vendor service or synthetic Host.
