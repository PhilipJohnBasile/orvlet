---
id: mcp-skills-extension
title: MCP Skills extension (io.modelcontextprotocol/skills, SEP-2640)
type: feature
---

# MCP Skills extension (`io.modelcontextprotocol/skills`, SEP-2640)

Orvlet supports the official MCP 2.x Skills extension (`io.modelcontextprotocol/skills`, SEP-2640, shipped in `@modelcontextprotocol/client@2.4.0` and `@modelcontextprotocol/server@2.4.0`) on both the MCP client and `orvlet mcp serve`. Local-first: skills are served only from explicit user-configured MCP servers or an explicit local `--skills-dir` folder; nothing contacts a remote catalog or downloads skills automatically.

## Client behavior (`McpAdapter` & `PooledMcpPort`)

- **Capability advertisement.** Every MCP client connection created by `McpAdapter` advertises `"io.modelcontextprotocol/skills": { directoryRead: true }` in `clientCapabilities.extensions` alongside MCP Apps (`io.modelcontextprotocol/ui`) and MCP Tasks (`io.modelcontextprotocol/tasks`).
- **Discovery and verified reads.** `McpPort` exposes:
  - `listSkillServers()`: returns connected server names whose negotiated server capabilities advertise `io.modelcontextprotocol/skills`.
  - `listSkills(request?, options?)`: uses SDK `SkillsClient.list()` across one or all skill-capable connected servers, returning validated `McpSkillDescriptor` entries (`uri`, `name`, `description`, `frontmatter`, `resources`—preserving `"dynamic"` resource metadata when declared by the server—and optional `ttlMs`/`cacheScope`) and per-server errors without failing healthy servers.
  - `getSkill(request, options?)`: fetches one skill entry by its `SKILL.md` URI via `SkillsClient.get(uri)`, preserving static resource entries or `"dynamic"` metadata in the returned descriptor.
  - `readSkillFile(request, options?)`: verified-read port for `SKILL.md` or a supporting relative/absolute reference through `SkillsClient.read(skill, ref)` with full SHA-256 digest, byte size, listing membership, and YAML frontmatter verification. Any mismatch—and any unverified or `"dynamic"` skill resource (`skill.resources === "dynamic"` or `file.verified !== true`)—throws `SkillVerificationError` and fails closed before exposing `bytes`, `text`, `frontmatter`, or `body`. Unverified bytes are never returned.
  - `readSkillDirectory(request, options?)`: reads direct children of a skill directory via `SkillsClient.readDirectory(uri)` when the server advertises `directoryRead: true`.
- **Single owner.** `McpAdapter` owns live `Client` instances and per-call timeouts/signals; `SkillsClient` owns SEP-2640 wire verification; `PooledMcpPort` forwards calls exclusively to the session's leased adapter. Calling any skill method on a disconnected server throws immediately and never starts a new process.

## Server behavior (`orvlet mcp serve`)

- **Opt-in publication.** `orvlet mcp serve --skills-dir <dir>` (or environment variable `ORVLET_MCP_SKILLS_DIR`) loads skills from `<dir>` at startup using `@modelcontextprotocol/server/ext/skills/node` (`loadSkills`) and attaches the resulting `SkillCatalog` to the `McpServer` instance before connecting the stdio transport.
- **Safety and verification.** `loadSkills` uses `nodeSkillFiles` (refusing symlinks and path traversal outside `<dir>`), computes SHA-256 digests and sizes for every file, enforces SEP-2640 per-skill limits (`SKILL_LIMITS`), serves `skills/list`, `skills/get`, `resources/read`, and `resources/directory/read`, advertises `capabilities.extensions["io.modelcontextprotocol/skills"]`, and attaches `2026-07-28` cache hints (`ttlMs`, `cacheScope: "private"`).
- **Failure semantics.** When `--skills-dir` is omitted, no skills extension capability is advertised. When `--skills-dir` cannot be read or contains invalid storage, `orvlet mcp serve` exits non-zero with a diagnostic on stderr and writes nothing malformed to stdout.

## Verification

- `apps/orvlet-cli/packages/adapters/test/mcp-skills-and-2x.test.ts`: end-to-end client-to-server proof with official `@modelcontextprotocol/server@2.4.0` `loadSkills` + `McpServer` verifying `listSkillServers`, `listSkills`, `getSkill`, `readSkillFile` (`SKILL.md` + supporting file), `readSkillDirectory`, fail-closed `SkillVerificationError` on tampered file bytes, and fail-closed `SkillVerificationError` with zero payload exposure on `"dynamic"` (`verified: false`) skill resources alongside a verified static (`verified: true`) control.
- `apps/orvlet-cli/packages/cli/test/mcp-serve-2x.test.ts`: connects SDK `SkillsClient` to `orvlet mcp serve --skills-dir` and verifies live `skills/list`, `skills/get`, verified `SKILL.md` read, and directory listing.
