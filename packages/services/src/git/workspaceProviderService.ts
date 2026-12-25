import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import {
  expandWorkspaceProviderArgs,
  validateWorkspaceProvider,
  type WorkspaceProviderCreateRequest,
  type WorkspaceProviderCreateResult,
  type WorkspaceProviderDefinition,
  type WorkspaceProviderEntry,
  type WorkspaceProviderListRequest,
  type WorkspaceProviderMetadata,
  type WorkspaceProviderRemoveRequest,
  type WorkspaceProviderRemoveResult,
} from "@orvlet/shared";
import { getOrvletDataRootDir } from "../paths.js";
import { createGitCommandProvider, userInitiatedTrust, type GitCommandProvider } from "./providers/gitCommandProvider.js";
import type { WorktreeFolderTrustInheritance } from "./worktreeService.js";

/** Spec: specs/worktrees.md, "Workspace providers" (row 3080). */

const COMMAND_TIMEOUT_MS = 120_000;
const BASELINE_MAX_FILES = 20_000;
const DIRTY_PATH_SAMPLE = 5;
const META_DIR = ".meta";

export class WorkspaceProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceProviderError";
  }
}

export interface WorkspaceProviderService {
  create(request: WorkspaceProviderCreateRequest): Promise<WorkspaceProviderCreateResult>;
  list(request: WorkspaceProviderListRequest): Promise<WorkspaceProviderEntry[]>;
  remove(request: WorkspaceProviderRemoveRequest): Promise<WorkspaceProviderRemoveResult>;
}

export interface WorkspaceProviderServiceOptions {
  /** Declared providers of this Host (Settings → Git). */
  providers: () => Promise<readonly WorkspaceProviderDefinition[]>;
  /** Root that holds `<sourceHash>/<id>`; defaults to `<dataRoot>/workspace-providers`. */
  root?: () => string;
  folderTrust?: WorktreeFolderTrustInheritance;
  gitCommandProvider?: GitCommandProvider;
  now?: () => Date;
}

async function realpathOrSelf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

function slug(value: string): string {
  const text = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/g, "");
  return text || "workspace";
}

async function runCommand(program: string, args: string[], cwd: string): Promise<{ ok: boolean; message: string }> {
  try {
    const { stdout, stderr } = await promisify(execFile)(program, args, { cwd, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true });
    return { ok: true, message: `${stdout}${stderr}`.trim().slice(0, 400) };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean; stderr?: string; code?: string | number };
    if (failure.killed) return { ok: false, message: `${program} did not finish within ${COMMAND_TIMEOUT_MS / 1000} seconds.` };
    if (failure.code === "ENOENT") return { ok: false, message: `${program} was not found.` };
    const detail = (failure.stderr ?? "").trim().split("\n").slice(-2).join(" ").slice(0, 300);
    return { ok: false, message: `${basename(program)} failed${typeof failure.code === "number" ? ` (exit ${failure.code})` : ""}${detail ? `: ${detail}` : "."}` };
  }
}

/** Relative path to `size:mtimeMs` for every regular file (and symlink) under `root`, bounded. */
async function fingerprintTree(root: string): Promise<{ files: Record<string, string>; truncated: boolean }> {
  const files: Record<string, string> = {};
  let truncated = false;
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (Object.keys(files).length >= BASELINE_MAX_FILES) {
        truncated = true;
        return;
      }
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        try {
          const stat = await lstat(full);
          files[relative(root, full)] = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
        } catch {
          // Vanished while walking.
        }
      }
    }
  };
  await walk(root);
  return { files, truncated };
}

export function createWorkspaceProviderService(options: WorkspaceProviderServiceOptions): WorkspaceProviderService {
  const git = options.gitCommandProvider ?? createGitCommandProvider();
  const rootOf = options.root ?? (() => join(getOrvletDataRootDir(), "workspace-providers"));
  const now = options.now ?? (() => new Date());

  async function sourceBucket(workspacePath: string): Promise<{ source: string; bucket: string }> {
    const source = await realpathOrSelf(workspacePath);
    const hash = createHash("sha256").update(source).digest("hex").slice(0, 16);
    const root = rootOf();
    await mkdir(root, { recursive: true });
    return { source, bucket: join(await realpathOrSelf(root), hash) };
  }

  async function readMetadata(bucket: string, id: string): Promise<WorkspaceProviderMetadata | null> {
    try {
      const parsed = JSON.parse(await readFile(join(bucket, META_DIR, `${id}.json`), "utf8")) as WorkspaceProviderMetadata;
      return parsed.version === 1 && parsed.id === id ? parsed : null;
    } catch {
      return null;
    }
  }

  async function writeMetadata(bucket: string, metadata: WorkspaceProviderMetadata): Promise<void> {
    const directory = join(bucket, META_DIR);
    await mkdir(directory, { recursive: true });
    const target = join(directory, `${metadata.id}.json`);
    const temporary = `${target}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temporary, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    await rename(temporary, target);
  }

  async function gitStatusEntries(path: string): Promise<string[] | null> {
    // Git-backed only when the folder is itself a checkout root, not merely inside some other repository.
    const top = await git.run({ cwd: path, args: ["rev-parse", "--show-toplevel"], ...userInitiatedTrust(["rev-parse"]) }).catch(() => null);
    if (!top || top.exitCode !== 0 || (await realpathOrSelf(top.stdout.trim())) !== (await realpathOrSelf(path))) return null;
    const status = await git.run({ cwd: path, args: ["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all"], maxOutputBytes: 4 * 1024 * 1024, ...userInitiatedTrust(["status"]) }).catch(() => null);
    if (!status || status.exitCode !== 0) return null;
    return status.stdout.split("\0").filter((entry) => /^[ MADRCU?!T]{2} /.test(entry));
  }

  async function dirtyAgainstBaseline(metadata: WorkspaceProviderMetadata): Promise<string[]> {
    if (metadata.gitBacked) {
      const entries = await gitStatusEntries(metadata.path);
      if (entries) return entries.filter((entry) => metadata.baseline[entry] === undefined).map((entry) => entry.slice(3));
    }
    const { files } = await fingerprintTree(metadata.path);
    const changed: string[] = [];
    for (const [path, fingerprint] of Object.entries(files)) if (metadata.baseline[path] !== fingerprint) changed.push(path);
    if (!metadata.baselineTruncated) for (const path of Object.keys(metadata.baseline)) if (files[path] === undefined) changed.push(path);
    return changed;
  }

  async function exists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch {
      return false;
    }
  }

  return {
    async create(request) {
      const provider = (await options.providers()).find((entry) => entry.id === request.providerId);
      if (!provider) throw new WorkspaceProviderError("That workspace provider is not declared. Add it in Settings → Git.");
      const invalid = validateWorkspaceProvider(provider);
      if (invalid) throw new WorkspaceProviderError(`The workspace provider is not usable: ${invalid}`);
      const { source, bucket } = await sourceBucket(request.workspacePath);
      const sourceStat = await lstat(source).catch(() => null);
      if (!sourceStat?.isDirectory()) throw new WorkspaceProviderError("The project folder does not exist.");
      const name = slug(request.name?.trim() || basename(source));
      const id = `${name}-${randomBytes(2).toString("hex")}`;
      const path = join(bucket, id);
      if (path === source || source.startsWith(`${path}${sep}`)) throw new WorkspaceProviderError("The project folder cannot be the workspace folder.");
      await mkdir(bucket, { recursive: true });
      const values = { source, path, name };
      const metadata: WorkspaceProviderMetadata = {
        version: 1,
        id,
        providerId: provider.id,
        providerName: provider.name,
        name,
        path,
        sourcePath: source,
        sourceProjectIdentity: request.workspaceIdentity?.trim() || request.workspacePath,
        createdAt: now().toISOString(),
        gitBacked: false,
        baseline: {},
        readiness: { state: "blocked", message: "Creating the workspace." },
      };
      await writeMetadata(bucket, metadata);
      const created = await runCommand(provider.create.program, expandWorkspaceProviderArgs(provider.create.args, values), source);
      if (!created.ok) {
        metadata.readiness = { state: "blocked", message: `Create command failed: ${created.message}` };
        await writeMetadata(bucket, metadata);
        return { metadata };
      }
      // Readiness: the folder exists exactly at {path}, is a real directory inside the bucket and is not empty.
      const stat = await lstat(path).catch(() => null);
      const resolved = stat ? await realpathOrSelf(path) : path;
      const entries = stat?.isDirectory() ? await readdir(path).catch(() => []) : [];
      if (!stat || !stat.isDirectory() || resolved !== path) {
        metadata.readiness = { state: "blocked", message: stat ? "The create command did not leave a plain folder at the workspace path." : "The create command finished but no folder exists at the workspace path." };
      } else if (entries.length === 0) {
        metadata.readiness = { state: "blocked", message: "The create command left an empty folder." };
      } else {
        const entriesNow = await gitStatusEntries(path);
        metadata.gitBacked = entriesNow !== null;
        if (entriesNow) {
          for (const entry of entriesNow) metadata.baseline[entry] = "git";
        } else {
          const tree = await fingerprintTree(path);
          metadata.baseline = tree.files;
          if (tree.truncated) metadata.baselineTruncated = true;
        }
        metadata.readiness = { state: "ready", message: "The workspace is ready." };
      }
      await writeMetadata(bucket, metadata);
      if (metadata.readiness.state !== "ready") return { metadata };
      let folderTrust: WorkspaceProviderCreateResult["folderTrust"];
      if (options.folderTrust) {
        try {
          const { inherited } = await options.folderTrust.inheritWorktreeTrust({
            parent: { workspacePath: request.workspacePath, ...(request.workspaceIdentity?.trim() ? { workspaceIdentity: request.workspaceIdentity.trim() } : {}) },
            worktreePath: path,
          });
          folderTrust = { status: inherited ? "inherited" : "not-inherited" };
        } catch (error) {
          folderTrust = { status: "error", message: error instanceof Error ? error.message : String(error) };
        }
      }
      return { metadata, ...(folderTrust ? { folderTrust } : {}) };
    },

    async list(request) {
      const { source, bucket } = await sourceBucket(request.workspacePath);
      const names = await readdir(join(bucket, META_DIR)).catch(() => [] as string[]);
      const out: WorkspaceProviderEntry[] = [];
      for (const file of names.filter((name) => name.endsWith(".json")).sort()) {
        const metadata = await readMetadata(bucket, file.slice(0, -".json".length));
        if (!metadata || metadata.sourcePath !== source) continue;
        const present = await exists(metadata.path);
        const dirty = present && metadata.readiness.state === "ready" ? await dirtyAgainstBaseline(metadata) : [];
        out.push({ metadata, exists: present, dirtyCount: dirty.length, dirtyPaths: dirty.slice(0, DIRTY_PATH_SAMPLE) });
      }
      return out;
    },

    async remove(request) {
      const { source, bucket } = await sourceBucket(request.workspacePath);
      const metadata = await readMetadata(bucket, request.id);
      // Only a workspace this Host created for this exact project, at the recorded path inside the bucket.
      if (!metadata || metadata.sourcePath !== source || dirname(metadata.path) !== bucket || basename(metadata.path) !== metadata.id) {
        return { status: "refused", message: "Only a workspace that Orvlet created for this project can be removed here." };
      }
      const present = await exists(metadata.path);
      if (present && metadata.readiness.state === "ready") {
        const dirty = await dirtyAgainstBaseline(metadata);
        if (dirty.length > 0 && request.discardChanges !== true) {
          return { status: "dirty", message: `The workspace has ${dirty.length} changed ${dirty.length === 1 ? "entry" : "entries"} since it was created.`, dirtyCount: dirty.length, dirtyPaths: dirty.slice(0, DIRTY_PATH_SAMPLE) };
        }
      }
      if (present) {
        const provider = (await options.providers()).find((entry) => entry.id === metadata.providerId);
        if (!provider) return { status: "refused", message: `The provider ${metadata.providerName} is no longer declared; declare it again to remove this workspace.` };
        const removed = await runCommand(provider.remove.program, expandWorkspaceProviderArgs(provider.remove.args, { source, path: metadata.path, name: metadata.name }), (await exists(source)) ? source : dirname(metadata.path));
        if (!removed.ok) return { status: "failed", message: `Remove command failed: ${removed.message}` };
        if (await exists(metadata.path)) return { status: "failed", message: "The remove command finished but the workspace folder is still there." };
      }
      await rm(join(bucket, META_DIR, `${metadata.id}.json`), { force: true });
      return { status: "removed", message: "The workspace was removed." };
    },
  };
}
