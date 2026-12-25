// Git LFS tracking, transfer and locks with the real `git lfs` command (specs/git-lfs-management.md).
// No LFS state is kept here: patterns, files and locks are read from Git LFS every time.
import {
  gitLfsActionRequestSchema,
  gitLfsActionResultSchema,
  gitLfsLocksSchema,
  gitLfsOverviewRequestSchema,
  gitLfsOverviewSchema,
  parseLfsTrackListing,
  type GitLfsActionRequest,
  type GitLfsActionResult,
  type GitLfsFile,
  type GitLfsLock,
  type GitLfsLocks,
  type GitLfsOverview,
  type GitLfsOverviewRequest,
} from "@orvlet/shared";
import { gitLocalText, type GitLocalRepository } from "./gitLocalRepository.js";
import {
  createGitCommandProvider,
  userInitiatedTrust,
  type GitCommandProvider,
} from "./providers/gitCommandProvider.js";
import { describeGitFailure, readCurrentBranch } from "./gitOperationState.js";

type ResolveRepository = (workspacePath: string) => Promise<GitLocalRepository>;
const TRANSFER_TIMEOUT_MS = 30 * 60_000;
const MAX_FILES = 5000;

function parseLocks(stdout: string): GitLfsLock[] {
  const parsed = JSON.parse(stdout.trim() || "[]") as unknown;
  const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" && "locks" in parsed ? (parsed as { locks: unknown }).locks : [];
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as { id?: unknown; path?: unknown; owner?: { name?: unknown }; locked_at?: unknown };
    if (typeof record.id !== "string" || typeof record.path !== "string") return [];
    return [{
      id: record.id.slice(0, 256),
      path: gitLocalText(record.path),
      owner: typeof record.owner?.name === "string" ? gitLocalText(record.owner.name).slice(0, 256) : "",
      lockedAt: typeof record.locked_at === "string" ? record.locked_at.slice(0, 64) : "",
    }];
  });
}

export function createGitLfsService(options: { resolve: ResolveRepository; commandProvider?: GitCommandProvider }) {
  const commands = options.commandProvider ?? createGitCommandProvider();

  async function lfs(repository: GitLocalRepository, args: string[], timeoutMs = 60_000) {
    return await commands.run({
      cwd: repository.repoRoot,
      args: ["lfs", ...args],
      timeoutMs,
      maxOutputBytes: 4 * 1024 * 1024,
      // Panel reads at `read`; pull, push, lock and prune are the user's actions (specs/git-hardening.md).
      ...userInitiatedTrust(["lfs", ...args]),
    });
  }

  function fail(action: string, result: { stderr: string; stdout: string; timedOut: boolean }): never {
    if (result.timedOut) throw new Error(`git lfs ${action} timed out.`);
    throw new Error(`git lfs ${action} failed. ${describeGitFailure(result.stderr, result.stdout)}`);
  }

  return {
    async getLfsOverview(input: GitLfsOverviewRequest): Promise<GitLfsOverview> {
      const { workspacePath } = gitLfsOverviewRequestSchema.parse(input);
      const repository = await options.resolve(workspacePath);
      const version = await lfs(repository, ["version"]);
      if (version.exitCode !== 0) {
        return gitLfsOverviewSchema.parse({ installed: false, version: null, patterns: [], files: [], truncated: false });
      }
      const track = await lfs(repository, ["track"]);
      if (track.exitCode !== 0) fail("track", track);
      const listing = await lfs(repository, ["ls-files", "--long", "--size", "--json"]);
      if (listing.exitCode !== 0) fail("ls-files", listing);
      const parsed = JSON.parse(listing.stdout.trim() || "{}") as { files?: unknown };
      const files: GitLfsFile[] = (Array.isArray(parsed.files) ? parsed.files : []).flatMap((item: unknown) => {
        const file = item as { name?: unknown; oid?: unknown; size?: unknown; downloaded?: unknown; checkout?: unknown };
        if (typeof file?.name !== "string") return [];
        return [{
          path: gitLocalText(file.name),
          oid: typeof file.oid === "string" ? file.oid.slice(0, 128) : "",
          sizeBytes: typeof file.size === "number" && file.size >= 0 ? Math.floor(file.size) : 0,
          state: file.downloaded === true && file.checkout !== false ? "materialized" as const : "pointer" as const,
        }];
      });
      return gitLfsOverviewSchema.parse({
        installed: true,
        version: gitLocalText(version.stdout.trim()).slice(0, 512),
        patterns: parseLfsTrackListing(track.stdout),
        files: files.slice(0, MAX_FILES),
        truncated: files.length > MAX_FILES,
      });
    },

    async listLfsLocks(input: GitLfsOverviewRequest): Promise<GitLfsLocks> {
      const { workspacePath } = gitLfsOverviewRequestSchema.parse(input);
      const repository = await options.resolve(workspacePath);
      const result = await lfs(repository, ["locks", "--json"]);
      if (result.exitCode !== 0) fail("locks", result);
      return gitLfsLocksSchema.parse({ locks: parseLocks(result.stdout) });
    },

    async runLfsAction(input: GitLfsActionRequest): Promise<GitLfsActionResult> {
      const request = gitLfsActionRequestSchema.parse(input);
      const repository = await options.resolve(request.workspacePath);
      const done = (message: string, lock: GitLfsLock | null = null) => gitLfsActionResultSchema.parse({ message, lock });
      switch (request.action) {
        case "track": {
          const result = await lfs(repository, ["track", "--", request.pattern]);
          if (result.exitCode !== 0) fail("track", result);
          return done(`Tracking ${request.pattern} with Git LFS. Commit .gitattributes to share it.`);
        }
        case "untrack": {
          const result = await lfs(repository, ["untrack", "--", request.pattern]);
          if (result.exitCode !== 0) fail("untrack", result);
          return done(`${request.pattern} is no longer tracked by Git LFS. Commit .gitattributes to share it.`);
        }
        case "pull": {
          const include = request.paths?.length ? [`--include=${request.paths.join(",")}`] : [];
          const result = await lfs(repository, ["pull", ...include], TRANSFER_TIMEOUT_MS);
          if (result.exitCode !== 0) fail("pull", result);
          return done(include.length ? `Downloaded content for ${request.paths!.length} file(s).` : "Downloaded Git LFS content for this checkout.");
        }
        case "push": {
          const branch = await readCurrentBranch(repository.run);
          if (!branch) throw new Error("Check out a branch to push its Git LFS objects.");
          const result = await lfs(repository, ["push", "--", request.remote, branch], TRANSFER_TIMEOUT_MS);
          if (result.exitCode !== 0) fail("push", result);
          return done(`Uploaded Git LFS objects of ${branch} to ${request.remote}.`);
        }
        case "lock": {
          const result = await lfs(repository, ["lock", "--json", "--", request.path]);
          if (result.exitCode !== 0) fail("lock", result);
          // `git lfs lock --json` answers one object `{ lock: {...} }`; older git-lfs
          // versions answered an array. Accept both without inventing a lock.
          let raw: unknown = [];
          try { raw = JSON.parse(result.stdout.trim() || "[]"); } catch { raw = []; }
          const one = raw && typeof raw === "object" && !Array.isArray(raw) && "lock" in raw
            ? (raw as { lock: unknown }).lock
            : raw;
          const [lock] = parseLocks(JSON.stringify(Array.isArray(one) ? one : [one]));
          return done(`Locked ${request.path}.`, lock ?? null);
        }
        case "unlock": {
          const result = await lfs(repository, ["unlock", "--json", ...(request.force ? ["--force"] : []), `--id=${request.lockId}`]);
          if (result.exitCode !== 0) fail("unlock", result);
          return done("Unlocked.");
        }
      }
    },
  };
}
export type GitLfsService = ReturnType<typeof createGitLfsService>;
