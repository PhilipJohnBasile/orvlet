// Single resolver for workspace hook trust identity (specs/hooks.md, row 3311).
// Host hooksService and CLI callers share this implementation so trust lookup stays aligned.
// Only local Orvlet-managed worktrees under `<dataBaseDir>/.orvlet/worktrees/<repoHash>/<taskId>`
// inherit their verified source repository's trust identity; any verification failure falls back
// to the workspace's own path (no inheritance, no extra authorization).
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { FOLDER_TRUST_PATH_SEGMENTS, isFolderTrustedForAutomation, parseFolderTrustText } from "../folder-trust.js";
import { parseRemoteWorkspaceIdentity } from "../remote-workspace-identity.js";

/** Relative segments from dataBaseDir to the default managed worktrees root: `<dataBaseDir>/.orvlet/worktrees`. */
export const MANAGED_WORKTREE_HOME_SEGMENTS = [".orvlet", "worktrees"] as const;

/** Orvlet worktree repo bucket: first 16 lowercase hex chars of SHA-256(realpath(commonDir)). */
const REPO_HASH_BUCKET_PATTERN = /^[0-9a-f]{16}$/;
/** Matches worktreeService TASK_ID_PATTERN; excludes dotfiles such as `.meta`, `.parking`, `.apfs-cache`. */
const WORKTREE_TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const REMOTE_IDENTITY_PREFIX = "remote:";
const GITDIR_PREFIX = "gitdir:";
const WORKTREES_DIRNAME = "worktrees";
const GIT_DIRNAME = ".git";

export interface ManagedWorktreePathParts {
  managedRoot: string;
  bucket: string;
  name: string;
  /** `<managedRoot>/<bucket>/<name>` */
  worktreeRoot: string;
  /** Path relative to `worktreeRoot`; empty string when the input is `worktreeRoot` itself. */
  relativePath: string;
}

/** Read-only filesystem port; callers adapt `node:fs/promises` or inject a mock in tests. */
export interface WorkspaceHookTrustIdentityFs {
  readFile(path: string): Promise<string>;
  realpath(path: string): Promise<string>;
  /** Returns null when the path does not exist. */
  stat(path: string): Promise<{ isFile: boolean; isDirectory: boolean } | null>;
}

const nodeTrustFs: WorkspaceHookTrustIdentityFs = {
  readFile: (path) => readFile(path, "utf8"),
  realpath,
  stat: async (path) => {
    try {
      const info = await stat(path);
      return { isFile: info.isFile(), isDirectory: info.isDirectory() };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
};

export interface ResolveWorkspaceHookTrustIdentityInput {
  workspacePath: string;
  workspaceIdentity?: string;
  /** App data base directory (`ORVLET_DATA_BASE_DIR` / `getDataBaseDir()` / home dir). */
  dataBaseDir: string;
  /** Optional custom worktrees root; defaults to `<dataBaseDir>/.orvlet/worktrees`. */
  managedWorktreesRoot?: string;
}

export function resolveManagedWorktreeRoot(dataBaseDir: string): string {
  return join(dataBaseDir, ...MANAGED_WORKTREE_HOME_SEGMENTS);
}

export function isSamePath(left: string, right: string): boolean {
  return relative(left, right) === "";
}

export function isPathInside(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/**
 * Parses `<managedRoot>/<repoHash>/<taskId>[/<relativePath>]`.
 * Callers should pass `realpath`-canonicalized paths to avoid symlink escapes.
 */
export function parseManagedWorktreePath(
  managedRoot: string,
  candidatePath: string,
): ManagedWorktreePathParts | null {
  if (!isPathInside(managedRoot, candidatePath)) return null;
  const rel = relative(managedRoot, candidatePath);
  if (rel === "") return null;
  const segments = rel.split(sep).filter((segment) => segment.length > 0);
  const [bucket, name, ...rest] = segments;
  if (
    !bucket ||
    !name ||
    !REPO_HASH_BUCKET_PATTERN.test(bucket) ||
    !WORKTREE_TASK_ID_PATTERN.test(name)
  ) {
    return null;
  }
  return {
    managedRoot,
    bucket,
    name,
    worktreeRoot: join(managedRoot, bucket, name),
    relativePath: rest.join(sep),
  };
}

/**
 * Resolves the trust identity for a workspace:
 * - Remote identities (`remote:...`) keep their host namespace bound to the execution `workspacePath`
 *   and never enter local worktree resolution or match bare local paths.
 * - Local managed worktrees map to their verified source repository path when all four Git link
 *   invariants pass; otherwise they fail closed to `workspacePath`.
 */
export async function resolveWorkspaceHookTrustIdentity(
  input: ResolveWorkspaceHookTrustIdentityInput,
  fs: WorkspaceHookTrustIdentityFs = nodeTrustFs,
): Promise<string> {
  const identity = input.workspaceIdentity?.trim();
  if (identity) {
    const remote = remoteWorkspaceTrustIdentity(identity, input.workspacePath);
    if (remote) return remote;
    if (!isSamePath(resolve(identity), resolve(input.workspacePath))) {
      return identity;
    }
  }
  const fallback = identity || input.workspacePath;
  try {
    const mapped = await resolveManagedWorktreeSourcePath(
      input.workspacePath,
      input.dataBaseDir,
      fs,
      input.managedWorktreesRoot,
    );
    return mapped ?? fallback;
  } catch {
    // Fail closed to the workspace's own path on any verification or I/O error.
    return fallback;
  }
}

/**
 * List persisted approvals for inspection only. The runtime rechecks live policy, the
 * grant and Git links independently. Never expand a direct grant by following aliases.
 */
export async function inspectWorkspaceHookGrantIdentities(
  input: ResolveWorkspaceHookTrustIdentityInput,
  home: string,
): Promise<string[]> {
  const owner = input.workspaceIdentity?.trim() || input.workspacePath;
  const source = await resolveWorkspaceHookTrustIdentity(input);
  if (owner !== input.workspacePath) return [owner.startsWith(REMOTE_IDENTITY_PREFIX) ? source : owner];
  if (source === owner) return [owner];
  try {
    const parsed = parseFolderTrustText(await readFile(join(home, ...FOLDER_TRUST_PATH_SEGMENTS), "utf8"));
    if (parsed.ok && [owner, source].every(key => isFolderTrustedForAutomation({ file: parsed.file, key }))) {
      return [owner, source];
    }
  } catch {
    // A missing or unreadable policy cannot justify borrowed approval.
  }
  return [owner];
}

/**
 * Maps a path inside a verified Orvlet-managed worktree to the corresponding path in its
 * source repository. Returns null if the path is not inside a managed worktree or if any
 * Git backlink/commondir check fails.
 */
export async function resolveManagedWorktreeSourcePath(
  workspacePath: string,
  dataBaseDir: string,
  fs: WorkspaceHookTrustIdentityFs,
  managedWorktreesRoot?: string,
): Promise<string | null> {
  const configuredRoot = managedWorktreesRoot?.trim() || resolveManagedWorktreeRoot(dataBaseDir);
  const managedRoot = await fs.realpath(configuredRoot);
  const realWorkspace = await fs.realpath(workspacePath);
  const parts = parseManagedWorktreePath(managedRoot, realWorkspace);
  if (!parts) return null;

  // 1. `<worktreeRoot>/.git` must be a non-symlink regular file pointing (`gitdir:`) to `<common>/worktrees/<id>`.
  const dotGit = join(parts.worktreeRoot, GIT_DIRNAME);
  const dotGitStat = await fs.stat(dotGit);
  if (!dotGitStat?.isFile) return null;
  const realDotGit = await fs.realpath(dotGit);
  // Reject a spoofed `.git` symlink pointing at another managed worktree's `.git` file.
  if (!isSamePath(realDotGit, dotGit)) return null;
  const adminDir = await fs.realpath(
    resolveGitPointer(parts.worktreeRoot, await fs.readFile(realDotGit), GITDIR_PREFIX),
  );
  const worktreesDir = dirname(adminDir);
  if (!isSamePath(join(dirname(worktreesDir), WORKTREES_DIRNAME), worktreesDir)) return null;
  const common = dirname(worktreesDir);
  if (createHash("sha256").update(common).digest("hex").slice(0, 16) !== parts.bucket) return null;

  // 2. Reverse backlink: `<admin>/gitdir` must point back to this checkout's canonical `.git` file.
  const backlink = await fs.realpath(
    resolveGitPointer(adminDir, await fs.readFile(join(adminDir, "gitdir")), ""),
  );
  if (!isSamePath(backlink, realDotGit)) return null;

  // 3. `<admin>/commondir` must resolve to `<common>`.
  const commondir = await fs.realpath(
    resolveGitPointer(adminDir, await fs.readFile(join(adminDir, "commondir")), ""),
  );
  if (!isSamePath(commondir, common)) return null;

  // 4. `<common>` must be `<sourceRoot>/.git` as a non-symlink directory under canonical `sourceRoot`.
  const sourceRoot = dirname(common);
  if (!isSamePath(await fs.realpath(sourceRoot), sourceRoot)) return null;
  const sourceDotGit = join(sourceRoot, GIT_DIRNAME);
  const sourceDotGitStat = await fs.stat(sourceDotGit);
  if (!sourceDotGitStat?.isDirectory) return null;
  const realSourceDotGit = await fs.realpath(sourceDotGit);
  if (!isSamePath(realSourceDotGit, sourceDotGit) || !isSamePath(realSourceDotGit, common)) {
    return null;
  }

  return parts.relativePath ? join(sourceRoot, parts.relativePath) : sourceRoot;
}

function remoteWorkspaceTrustIdentity(identity: string, workspacePath: string): string | null {
  if (!identity.startsWith(REMOTE_IDENTITY_PREFIX)) return null;
  const parsed = parseRemoteWorkspaceIdentity(identity);
  if (!parsed) return identity;
  const hostId = identity.slice(0, -(parsed.workspacePath.length + 1));
  const normalizedPath = normalizeWorkspacePathForRemoteTrust(workspacePath);
  const candidate = `${hostId}:${normalizedPath}`;
  const reparsed = parseRemoteWorkspaceIdentity(candidate);
  if (!reparsed || candidate.slice(0, -(reparsed.workspacePath.length + 1)) !== hostId) {
    return identity;
  }
  return candidate;
}

function normalizeWorkspacePathForRemoteTrust(workspacePath: string): string {
  const normalized = workspacePath.replace(/\\/g, "/").replace(/\/+/g, "/");
  const trimmed = normalized.replace(/^\/+|\/+$/g, "");
  return `/${trimmed}`;
}

/** Parses a `.git` pointer or Git admin pointer file; relative paths resolve against `baseDir`. */
function resolveGitPointer(baseDir: string, content: string, prefix: string): string {
  const line = content.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const value = prefix ? (line.startsWith(prefix) ? line.slice(prefix.length).trim() : "") : line;
  if (!value) throw new Error("Invalid git pointer file");
  return isAbsolute(value) ? value : resolve(baseDir, value);
}
