// Files that may contain secrets (specs/tool-approvals.md, "Files that may contain secrets").
// Pure path classification shared by the agent's permission flow and the Local Host's knowledge
// indexer (specs/knowledge-collections.md), so the two can never disagree about a path.

/** Names that are templates, never real secrets (`.env.example`, `server.key.sample`). */
const TEMPLATE_SUFFIX = /\.(example|sample|template)$/iu;
const ENV_NAME = /^(\.env(\..+)?|.+\.env|\.envrc)$/iu;
const KEY_EXTENSION = /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/iu;
const SSH_KEY_NAME = /^id_(rsa|dsa|ecdsa|ed25519)/iu;
const CREDENTIAL_NAME =
  /^(credentials(\..+)?|\.credentials.*|secrets\.(json|ya?ml|toml)|\.secrets|\.netrc|_netrc|\.git-credentials|\.pgpass|\.htpasswd|\.npmrc|\.pypirc|service[-_]account.*\.json)$/iu;
/** Folders whose whole content counts as secret. */
const SECRET_FOLDERS = new Set([".ssh", ".gnupg", ".aws"]);
/** Files identified by their last two or three path segments. */
const SECRET_TAILS: readonly (readonly string[])[] = [
  [".docker", "config.json"],
  [".kube", "config"],
  [".config", "gh", "hosts.yml"],
];

function segmentsOf(path: string): string[] {
  return path.split(/[/\\]+/u).filter((segment) => segment.length > 0);
}

/**
 * Orvlet's own secret state inside its data folder (specs/tool-approvals.md, "Orvlet's private
 * state"), relative to that folder: the headless server's keys, tokens and device registry (the whole
 * `cli/serve` folder), the credential store (provider keys, MCP OAuth tokens, the audit signing key
 * and anchor), the security findings ledger's seal key, remote-control device tokens, messaging-channel
 * bot tokens and the storage encryption record, Chronicle's screen memory (text captured from the
 * screen, specs/chronicle-screen-memory.md) and browser memory (pages the user visited, specs/browser-memory.md).
 * Agent tools never read or write these, whatever the mode or rules.
 */
const ORVLET_PRIVATE_FOLDERS: readonly (readonly string[])[] = [
  ["cli", "serve"],
  ["chronicle"],
  ["browser-memory"],
  ["v2", "run", "plugin-routes"],
  ["v2", "run", "provider-hosts"],
  ["v2", "run", "agent-keepers"],
];
const ORVLET_PRIVATE_FILES: readonly (readonly string[])[] = [
  ["cli", "command-sandbox.json"],
  // The restricted profile and its history (specs/restricted-profile.md): the agent never edits them.
  ["cli", "restricted-profile.json"],
  // The key that seals the security findings ledger and its head records, which share the key's name
  // as a prefix (specs/security-finding-validation.md).
  ["cli", "security-findings-seal.key"],
  ["v2", "credentials.json"],
  ["v2", ".credentials.json"],
  ["v2", "remote-control.json"],
  ["v2", "messaging-channels.json"],
  ["v2", "storage-encryption.json"],
];
/** Files identified anywhere by their last segments: the desktop's MCP bridge token record. */
const ORVLET_PRIVATE_TAILS: readonly (readonly string[])[] = [["mcp-bridge", "bridge.json"], ["mcp-bridge", "bridge.sock"]];

function startsWithSegments(segments: readonly string[], prefix: readonly string[]): boolean {
  return segments.length >= prefix.length && prefix.every((part, index) => segments[index] === part);
}

function matchesPrivateRelative(relative: readonly string[]): boolean {
  if (ORVLET_PRIVATE_FOLDERS.some((folder) => startsWithSegments(relative, folder))) return true;
  // A private file matches by name prefix: its temporary, lock and backup files are private too.
  return ORVLET_PRIVATE_FILES.some(
    (file) =>
      relative.length === file.length &&
      startsWithSegments(relative.slice(0, -1), file.slice(0, -1)) &&
      relative.at(-1)!.startsWith(file.at(-1)!),
  );
}

/**
 * True when `path` names Orvlet's private state: below a `.orvlet` folder segment (as written, so
 * `~/.orvlet/cli/serve/owner.token` and `$HOME/.orvlet/v2/credentials.json` count), below one of
 * `roots` (Orvlet's data folders, for a custom storage folder), or one of the private tails.
 */
export function isOrvletPrivateStatePath(path: string, roots: readonly string[] = []): boolean {
  const segments = segmentsOf(path.trim()).map((segment) => segment.toLowerCase());
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index] === ".orvlet" && matchesPrivateRelative(segments.slice(index + 1))) return true;
  }
  for (const root of roots) {
    const rootSegments = segmentsOf(root.trim()).map((segment) => segment.toLowerCase());
    if (rootSegments.length > 0 && startsWithSegments(segments, rootSegments) && matchesPrivateRelative(segments.slice(rootSegments.length)))
      return true;
  }
  const lastSegment = segments.at(-1) ?? "";
  if (lastSegment.startsWith("foundation-models-bridge-") && lastSegment.includes(".json")) return true;
  if (
    segments.some(
      (segment) =>
        /^orvlet-th-[0-9]+-[0-9a-f]+$/u.test(segment) ||
        /^orvlet-th-[0-9a-f]{32}$/u.test(segment) ||
        /^orvlet-provider-[0-9a-f]+$/u.test(segment) ||
        /^orvlet-mcp-[0-9a-f]{16}$/u.test(segment) ||
        /^orvlet-agent-[0-9a-f]{16}$/u.test(segment),
    )
  ) {
    return true;
  }
  return ORVLET_PRIVATE_TAILS.some(
    (tail) => segments.length >= tail.length && tail.every((part, index) => segments[segments.length - tail.length + index] === part),
  );
}

/**
 * Settings inside Orvlet's data folder that start programs or grant trust later, relative to that
 * folder. A file matches by name prefix, with or without a leading dot, so its temporary, lock and
 * backup files do too; a folder matches with everything inside it.
 */
const ORVLET_WRITE_PROTECTED_FILES: readonly (readonly string[])[] = [
  ["cli", "config.json"],
  ["lsp.json"],
  ["cli", "folder-trust.json"],
  // Repository trust for user Git actions (specs/git-hardening.md).
  ["git-repository-trust-v1.json"],
  // Only the Host changes managed checkout paths and custom command approvals.
  ["v2", "task-folders.json"],
  ["v2", "task-folder-layout-approvals.json"],
  ["cli", "project-mcp-approvals.json"],
  ["cli", "config-inheritance.json"],
  // The approval reviewer's adversary-mode policy (only the Settings page writes it).
  ["cli", "approval-reviewer.json"],
  ["cli", "reviewer-policy.md"],
  // Debug adapters (specs/debugging.md) and the plugin records (specs/plugin-sources.md) start programs.
  ["dap.json"],
  ["cli", "plugins", "installed_plugins.json"],
  ["cli", "plugins", "known_marketplaces.json"],
];
const ORVLET_WRITE_PROTECTED_FOLDERS: readonly (readonly string[])[] = [
  ["security"],
  ["cli", "security"],
  ["cli", "plugins", "marketplaces"],
  ["cli", "plugins", "cache"],
];
/** MCP server lists relative to the home folder (the last one also anywhere, as before). */
const HOME_WRITE_PROTECTED_FILES: readonly (readonly string[])[] = [
  [".cursor", "mcp.json"],
  [".config", "opencode", "opencode.json"],
  [".agents", "mcp.json"],
];

function nameMatchesPrefix(name: string, protectedName: string): boolean {
  return name.replace(/^\./u, "").startsWith(protectedName.replace(/^\./u, ""));
}

function matchesFileByPrefix(relative: readonly string[], file: readonly string[]): boolean {
  return (
    relative.length === file.length &&
    startsWithSegments(relative.slice(0, -1), file.slice(0, -1)) &&
    nameMatchesPrefix(relative.at(-1)!, file.at(-1)!)
  );
}

function matchesWriteProtectedRelative(relative: readonly string[]): boolean {
  if (ORVLET_WRITE_PROTECTED_FOLDERS.some((folder) => startsWithSegments(relative, folder))) return true;
  return ORVLET_WRITE_PROTECTED_FILES.some((file) => matchesFileByPrefix(relative, file));
}

/**
 * Settings that start programs or grant trust later (hooks, MCP servers, language servers, folder and
 * hook trust, project MCP approvals, imported configuration): agent file tools may read them but
 * never change them (specs/tool-approvals.md, "Write-protected settings"). Inside any `.orvlet`
 * segment or one of `roots`; `~/.agents/mcp.json` anywhere; and, relative to `home`, the MCP server
 * lists Orvlet imports from other tools.
 */
export function isOrvletWriteProtectedPath(path: string, roots: readonly string[] = [], home?: string): boolean {
  const segments = segmentsOf(path.trim()).map((segment) => segment.toLowerCase());
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index] === ".orvlet" && matchesWriteProtectedRelative(segments.slice(index + 1))) return true;
  }
  const agentsMcp = segments.slice(-2);
  if (agentsMcp.length === 2 && agentsMcp[0] === ".agents" && nameMatchesPrefix(agentsMcp[1]!, "mcp.json")) return true;
  const under = (root: string) => {
    const rootSegments = segmentsOf(root.trim()).map((segment) => segment.toLowerCase());
    return rootSegments.length > 0 && startsWithSegments(segments, rootSegments) ? segments.slice(rootSegments.length) : undefined;
  };
  if (roots.some((root) => { const relative = under(root); return relative !== undefined && matchesWriteProtectedRelative(relative); })) return true;
  const inHome = home ? under(home) : undefined;
  return inHome !== undefined && HOME_WRITE_PROTECTED_FILES.some((file) => matchesFileByPrefix(inHome, file));
}

/** True when `path` (absolute or relative) names a file that may contain secrets. */
export function isSecretFilePath(path: string): boolean {
  if (isOrvletPrivateStatePath(path)) return true;
  const segments = segmentsOf(path.trim());
  const name = segments.at(-1);
  if (!name || name === "." || name === "..") return false;
  if (TEMPLATE_SUFFIX.test(name)) return false;
  if (ENV_NAME.test(name) || KEY_EXTENSION.test(name) || CREDENTIAL_NAME.test(name)) return true;
  if (SSH_KEY_NAME.test(name) && !/\.pub$/iu.test(name)) return true;
  const lower = segments.map((segment) => segment.toLowerCase());
  if (lower.slice(0, -1).some((segment) => SECRET_FOLDERS.has(segment))) return true;
  return SECRET_TAILS.some(
    (tail) => lower.length >= tail.length && tail.every((part, index) => lower[lower.length - tail.length + index] === part),
  );
}

/** What {@link hardLinkMayExposeSecret} needs to know about an existing path. */
export interface HardLinkFacts {
  /** The path is a regular file (after following symbolic links). */
  isFile: boolean;
  /** Number of hard links to the file (`stat().nlink`). */
  linkCount: number;
}

/**
 * True when a regular file has more than one hard link, so its name says nothing about its content:
 * `notes.md` may be another name of `.env` or of `~/.aws/credentials`, and a hard link cannot be
 * followed back to its other names without scanning the volume. Readers treat such a file like a
 * file that may contain secrets (specs/tool-approvals.md, "Files that may contain secrets").
 * Files below a `node_modules` folder are exempt: package managers (pnpm, Yarn, Bun) hard-link
 * installed packages from their store, and asking for each of them would make dependencies
 * unreadable. The agent's permission flow and the knowledge indexer both use it.
 */
export function hardLinkMayExposeSecret(path: string, facts: HardLinkFacts): boolean {
  if (!facts.isFile || facts.linkCount <= 1) return false;
  return !segmentsOf(path).some((segment) => segment === "node_modules");
}
