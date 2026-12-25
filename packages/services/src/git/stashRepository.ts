import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { GIT_STASH_MAX_ENTRIES, gitStashObjectIdSchema, type GitStashEntry } from "@orvlet/shared";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";
import type { GitCliRepo } from "./repo/gitCliTypes.js";
import {
  createGitLocalRepository,
  gitLocalSuccess as stashSuccess,
  gitLocalText as stashText,
  type GitLocalRun,
} from "./gitLocalRepository.js";
export {
  gitLocalSuccess as stashSuccess,
  gitLocalText as stashText,
} from "./gitLocalRepository.js";
export type StashRun = GitLocalRun;
export function parseStashes(output: string): GitStashEntry[] {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 2 !== 0 || (output.length > 0 && !output.endsWith("\0")))
    throw new Error("Git returned an incomplete stash list. Refresh and try again.");
  const entries: GitStashEntry[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    entries.push({
      index: i / 2,
      commitId: gitStashObjectIdSchema.parse(fields[i]),
      message: stashText(fields[i + 1]!),
    });
  }
  return entries;
}
export async function readStashes(run: StashRun) {
  const result = await run(
    [
      "stash",
      "list",
      "--no-color",
      "--no-show-signature",
      "--no-notes",
      "-z",
      "--format=%H%x00%gs",
      `--max-count=${GIT_STASH_MAX_ENTRIES + 1}`,
    ],
    1024 * 1024,
  );
  stashSuccess(result, "reading stashes");
  const entries = parseStashes(result.stdout);
  return {
    entries: entries.slice(0, GIT_STASH_MAX_ENTRIES),
    truncated: entries.length > GIT_STASH_MAX_ENTRIES,
    fingerprint: createHash("sha256").update(result.stdout).digest("hex"),
  };
}
export async function readStashConflicts(run: StashRun): Promise<string[]> {
  const result = await run(["ls-files", "--unmerged", "-z"], 1024 * 1024);
  stashSuccess(result, "checking conflicts");
  return [
    ...new Set(
      result.stdout
        .split("\0")
        .filter(Boolean)
        .map((line) => line.slice(line.indexOf("\t") + 1)),
    ),
  ];
}
// Admission is process-local serialization, not an external Git lock or a persistent queue.
const mutations = new Map<string, Promise<unknown>>();
export async function serializeStashMutation<T>(
  commonDirectory: string,
  action: () => Promise<T>,
): Promise<T> {
  const previous = mutations.get(commonDirectory) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(action);
  mutations.set(commonDirectory, task);
  try {
    return await task;
  } finally {
    if (mutations.get(commonDirectory) === task) mutations.delete(commonDirectory);
  }
}

export function createStashRepository(options: {
  repo: GitCliRepo;
  commandProvider?: GitCommandProvider;
}) {
  const resolve = createGitLocalRepository({
    ...options,
    operationName: "stash",
    refreshLabel: "stashes",
  });
  return async (workspacePath: string) => {
    const repository = await resolve(workspacePath);
    const { gitDirectory, run } = repository;
    return {
      ...repository,
      async assertNoOperation() {
        for (const name of [
          "MERGE_HEAD",
          "rebase-merge",
          "rebase-apply",
          "CHERRY_PICK_HEAD",
          "REVERT_HEAD",
          "sequencer",
        ]) {
          try {
            await access(join(gitDirectory, name));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
          }
          throw new Error("Finish the current Git operation before changing stashes.");
        }
        if ((await readStashConflicts(run)).length)
          throw new Error("Resolve the existing conflicts before changing stashes.");
      },
    };
  };
}
export type StashRepository = Awaited<ReturnType<ReturnType<typeof createStashRepository>>>;
