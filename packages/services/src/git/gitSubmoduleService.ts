// Git submodules and parent pointer review (specs/git-submodule-lifecycle.md). Every value comes from
// real Git: `.gitmodules`, the index, HEAD's tree and `git submodule status`.
import { join } from "node:path";
import {
  GIT_SUBMODULE_REVIEW_MAX_COMMITS,
  computeSubmoduleStatus,
  gitSubmoduleActionRequestSchema,
  gitSubmoduleListRequestSchema,
  gitSubmoduleListSchema,
  gitSubmoduleReviewRequestSchema,
  gitSubmoduleReviewSchema,
  validateSubmoduleUrl,
  type GitSubmoduleActionRequest,
  type GitSubmoduleInfo,
  type GitSubmoduleList,
  type GitSubmoduleListRequest,
  type GitSubmoduleReview,
  type GitSubmoduleReviewRequest,
} from "@orvlet/shared";
import { gitLocalSuccess, gitLocalText, type GitLocalRepository } from "./gitLocalRepository.js";
import { createGitCommandProvider, type GitCommandProvider } from "./providers/gitCommandProvider.js";
import { describeGitFailure } from "./gitOperationState.js";

type ResolveRepository = (workspacePath: string) => Promise<GitLocalRepository>;
const NETWORK_TIMEOUT_MS = 10 * 60_000;
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

interface DeclaredSubmodule {
  name: string;
  path: string;
  url: string | null;
}

async function readDeclared(repository: GitLocalRepository): Promise<DeclaredSubmodule[]> {
  const paths = await repository.run(
    ["config", "--file", ".gitmodules", "--null", "--get-regexp", "^submodule\\..*\\.path$"],
    1024 * 1024,
  );
  if (paths.exitCode === 1) return [];
  gitLocalSuccess(paths, "reading .gitmodules");
  const urls = await repository.run(
    ["config", "--file", ".gitmodules", "--null", "--get-regexp", "^submodule\\..*\\.url$"],
    1024 * 1024,
  );
  const urlByName = new Map<string, string>();
  if (urls.exitCode === 0) {
    for (const record of urls.stdout.split("\0").filter(Boolean)) {
      const split = record.indexOf("\n");
      urlByName.set(record.slice("submodule.".length, split - ".url".length), record.slice(split + 1));
    }
  }
  return paths.stdout
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const split = record.indexOf("\n");
      const name = record.slice("submodule.".length, split - ".path".length);
      return { name, path: record.slice(split + 1), url: urlByName.get(name) ?? null };
    });
}

async function readPointer(repository: GitLocalRepository, args: string[]): Promise<string | null> {
  const result = await repository.run(args, 64 * 1024);
  if (result.exitCode !== 0) return null;
  const match = /^160000 (?:commit )?([a-f0-9]{40,64})\s/u.exec(result.stdout);
  return match ? match[1]! : null;
}

export function createGitSubmoduleService(options: { resolve: ResolveRepository; commandProvider?: GitCommandProvider }) {
  const commands = options.commandProvider ?? createGitCommandProvider();

  /** Runs inside the submodule's own working tree (its status or log), bounded and without hooks. */
  async function runInSubmodule(repository: GitLocalRepository, path: string, args: string[]) {
    return await commands.run({
      cwd: join(repository.repoRoot, path),
      // A submodule's own configuration is repository-controlled too: always `read` (specs/git-hardening.md).
      args,
      timeoutMs: 30_000,
      maxOutputBytes: 1024 * 1024,
    });
  }

  async function list(repository: GitLocalRepository): Promise<GitSubmoduleInfo[]> {
    const declared = await readDeclared(repository);
    if (declared.length === 0) return [];
    let status = await repository.run(["submodule", "status"], 1024 * 1024);
    if (status.exitCode !== 0) status = await repository.run(["submodule", "status", "--cached"], 1024 * 1024);
    const statusByPath = new Map<string, { prefix: string; commit: string; describe: string | null }>();
    for (const line of status.stdout.split("\n").filter(Boolean)) {
      const match = /^([ +\-U])([a-f0-9]{40,64}) (.+?)(?: \((.*)\))?$/u.exec(line);
      if (match) statusByPath.set(match[3]!, { prefix: match[1]!, commit: match[2]!, describe: match[4] ?? null });
    }
    const submodules: GitSubmoduleInfo[] = [];
    for (const entry of declared) {
      const state = statusByPath.get(entry.path);
      const prefix = state?.prefix ?? "-";
      const headPointer = await readPointer(repository, ["ls-tree", "HEAD", "--", entry.path]);
      const indexPointer = await readPointer(repository, ["ls-files", "--stage", "--", entry.path]);
      let hasLocalChanges = false;
      let checkedOutCommit: string | null = null;
      if (prefix !== "-") {
        const inner = await runInSubmodule(repository, entry.path, ["status", "--porcelain=v1"]);
        hasLocalChanges = inner.exitCode === 0 && inner.stdout.trim().length > 0;
        const head = await runInSubmodule(repository, entry.path, ["rev-parse", "HEAD"]);
        checkedOutCommit = head.exitCode === 0 && OBJECT_ID.test(head.stdout.trim()) ? head.stdout.trim() : null;
      }
      submodules.push({
        name: gitLocalText(entry.name).slice(0, 4096) || entry.path,
        path: entry.path,
        url: entry.url ? gitLocalText(entry.url) : null,
        headPointer,
        indexPointer,
        checkedOutCommit,
        describe: state?.describe ? gitLocalText(state.describe).slice(0, 512) : null,
        status: computeSubmoduleStatus({ prefix, headPointer, indexPointer, hasLocalChanges }),
        hasLocalChanges,
      });
    }
    return submodules;
  }

  async function requireDeclared(repository: GitLocalRepository, path: string): Promise<GitSubmoduleInfo> {
    const submodule = (await list(repository)).find((entry) => entry.path === path);
    if (!submodule) throw new Error(`${path} is not a submodule listed in .gitmodules.`);
    const url = validateSubmoduleUrl(submodule.url);
    if (!url.ok) throw new Error(url.reason);
    return submodule;
  }

  return {
    async listSubmodules(input: GitSubmoduleListRequest): Promise<GitSubmoduleList> {
      const { workspacePath } = gitSubmoduleListRequestSchema.parse(input);
      return gitSubmoduleListSchema.parse({ submodules: await list(await options.resolve(workspacePath)) });
    },

    async runSubmoduleAction(input: GitSubmoduleActionRequest): Promise<GitSubmoduleList> {
      const request = gitSubmoduleActionRequestSchema.parse(input);
      const repository = await options.resolve(request.workspacePath);
      const submodule = await requireDeclared(repository, request.path);
      let args: string[];
      if (request.action === "init") args = ["submodule", "init", "--", request.path];
      else if (request.action === "sync") args = ["submodule", "sync", "--", request.path];
      else if (request.action === "update") {
        if (submodule.hasLocalChanges) {
          throw new Error(`${request.path} has uncommitted changes. Commit or discard them inside the submodule before updating.`);
        }
        args = ["submodule", "update", "--init", ...(request.recursive ? ["--recursive"] : []), "--", request.path];
      } else {
        if (request.confirmed !== true) throw new Error("Confirm staging the new submodule pointer.");
        args = ["add", "--", request.path];
      }
      const result = await commands.run({
        cwd: repository.repoRoot,
        args,
        timeoutMs: request.action === "update" ? NETWORK_TIMEOUT_MS : 30_000,
        maxOutputBytes: 1024 * 1024,
        // The user's submodule action (specs/git-hardening.md): repository programs only once trusted.
        trust: "user-action",
        workspace: { workspacePath: request.workspacePath },
      });
      if (result.exitCode !== 0 || result.timedOut) {
        throw new Error(`git ${args.slice(0, 2).join(" ")} failed. ${describeGitFailure(result.stderr, result.stdout)}`);
      }
      return gitSubmoduleListSchema.parse({ submodules: await list(repository) });
    },

    async reviewSubmodulePointer(input: GitSubmoduleReviewRequest): Promise<GitSubmoduleReview> {
      const request = gitSubmoduleReviewRequestSchema.parse(input);
      const repository = await options.resolve(request.workspacePath);
      const submodule = await requireDeclared(repository, request.path);
      const oldPointer = submodule.headPointer;
      const newPointer = submodule.indexPointer !== submodule.headPointer ? submodule.indexPointer : submodule.checkedOutCommit;
      const base = { path: request.path, oldPointer, newPointer, added: [], removed: [], truncated: false };
      if (submodule.status === "uninitialized") {
        return gitSubmoduleReviewSchema.parse({ ...base, problem: "Initialize and update the submodule to review its commits." });
      }
      if (!oldPointer || !newPointer || oldPointer === newPointer) {
        return gitSubmoduleReviewSchema.parse({ ...base, problem: null });
      }
      for (const commit of [oldPointer, newPointer]) {
        const present = await runInSubmodule(repository, request.path, ["cat-file", "-e", `${commit}^{commit}`]);
        if (present.exitCode !== 0) {
          return gitSubmoduleReviewSchema.parse({ ...base, problem: `Commit ${commit.slice(0, 7)} is not in the submodule; run Update to fetch it.` });
        }
      }
      const range = async (from: string, to: string) => {
        const log = await runInSubmodule(repository, request.path, [
          "log", "--no-color", `--max-count=${GIT_SUBMODULE_REVIEW_MAX_COMMITS + 1}`, "--format=%H%x00%s", `${from}..${to}`,
        ]);
        if (log.exitCode !== 0) throw new Error(`Could not read the submodule history. ${describeGitFailure(log.stderr)}`);
        return log.stdout.split("\n").filter(Boolean).map((line) => {
          const [commitId = "", subject = ""] = line.split("\0");
          return { commitId, subject: gitLocalText(subject).slice(0, 1024) };
        });
      };
      const added = await range(oldPointer, newPointer);
      const removed = await range(newPointer, oldPointer);
      return gitSubmoduleReviewSchema.parse({
        ...base,
        added: added.slice(0, GIT_SUBMODULE_REVIEW_MAX_COMMITS),
        removed: removed.slice(0, GIT_SUBMODULE_REVIEW_MAX_COMMITS),
        truncated: added.length > GIT_SUBMODULE_REVIEW_MAX_COMMITS || removed.length > GIT_SUBMODULE_REVIEW_MAX_COMMITS,
        problem: null,
      });
    },
  };
}
export type GitSubmoduleService = ReturnType<typeof createGitSubmoduleService>;
