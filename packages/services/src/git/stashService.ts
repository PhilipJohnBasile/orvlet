import {
  gitStashRequestSchema,
  gitStashPreviewRequestSchema,
  gitStashMutationRequestSchema,
  gitStashResultSchema,
  gitStashMutationResultSchema,
  GIT_STASH_MAX_ENTRIES,
  type GitStashRequest,
  type GitStashPreviewRequest,
  type GitStashMutationRequest,
  type GitStashIdentity,
  type GitStashEntry,
  type GitStashMutationResult,
} from "@orvlet/shared";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";
import type { GitCliRepo } from "./repo/gitCliTypes.js";
import {
  createStashRepository,
  readStashes,
  readStashConflicts,
  serializeStashMutation,
  stashSuccess,
  stashText,
  type StashRepository,
} from "./stashRepository.js";
import {
  listStashRecoveries,
  preserveStashRecovery,
  verifyStashRecovery,
} from "./stashRecovery.js";
import { previewStash } from "./stashPreview.js";
import { assertNoStashFilters } from "./stashFilters.js";

type Admission = GitStashIdentity & { fingerprint: string };
async function admit(repository: StashRepository, request: Admission) {
  await repository.assertIdentity(request);
  const snapshot = await readStashes(repository.run);
  if (snapshot.truncated)
    throw new Error(
      "More than 200 stashes exist. Manage the older entries with Git before using stash actions here.",
    );
  if (snapshot.fingerprint !== request.fingerprint)
    throw new Error("The stash list changed. Refresh and select the entry again.");
  return snapshot;
}
function selected(entries: GitStashEntry[], request: { index: number; commitId: string }) {
  const entry = entries[request.index];
  if (!entry || entry.commitId !== request.commitId)
    throw new Error("The selected stash changed. Refresh and select it again.");
  return entry;
}
async function removeEntry(
  repository: StashRepository,
  request: Admission,
  entries: GitStashEntry[],
  entry: GitStashEntry,
) {
  await preserveStashRecovery(repository.run, entries);
  await admit(repository, request);
  const result = await repository.run(["stash", "drop", `stash@{${entry.index}}`]);
  stashSuccess(result, "removing the stash entry (recovery copies are retained)");
  const after = await readStashes(repository.run);
  const expected = entries
    .filter((_, index) => index !== entry.index)
    .map(({ commitId, message }) => ({ commitId, message }));
  const actual = after.entries.map(({ commitId, message }) => ({ commitId, message }));
  if (after.truncated || JSON.stringify(expected) !== JSON.stringify(actual))
    throw new Error(
      "The stash list changed during removal. Inspect the current list and Recovery copies; the outcome cannot be confirmed. Avoid concurrent external stash writes.",
    );
}

export function createGitStashService(options: {
  repo: GitCliRepo;
  commandProvider?: GitCommandProvider;
}) {
  const resolve = createStashRepository(options);
  async function mutate(
    repository: StashRepository,
    request: GitStashMutationRequest,
  ): Promise<GitStashMutationResult> {
    const snapshot = await admit(repository, request);
    if (
      (request.action === "create" || request.action === "restore") &&
      snapshot.entries.length >= GIT_STASH_MAX_ENTRIES
    )
      throw new Error(
        "The stash list already has 200 entries. Remove an entry before creating or restoring another one.",
      );
    await repository.assertNoOperation();
    if (request.action === "create" || request.action === "apply" || request.action === "pop")
      await assertNoStashFilters(
        repository.run,
        request.action === "create" ? undefined : request.commitId,
      );
    if (request.action === "create") {
      const status = await repository.run(
        [
          "status",
          "--porcelain=v1",
          "-z",
          request.includeUntracked ? "--untracked-files=all" : "--untracked-files=no",
        ],
        1024 * 1024,
      );
      stashSuccess(status, "checking changes to stash");
      if (!status.stdout)
        throw new Error("There are no changes matching the selected stash options.");
      await admit(repository, request);
      const result = await repository.run(
        [
          "stash",
          "push",
          ...(request.includeUntracked ? ["--include-untracked"] : []),
          "--message",
          request.name,
          "--",
        ],
        1024 * 1024,
      );
      stashSuccess(result, "creating a stash (inspect the checkout before retrying)");
      const after = await readStashes(repository.run);
      if (
        after.truncated ||
        after.entries.length !== snapshot.entries.length + 1 ||
        !after.entries
          .slice(1)
          .every((entry, index) => entry.commitId === snapshot.entries[index]?.commitId)
      )
        throw new Error(
          "Git finished, but the created stash could not be confirmed. Review the current list and checkout before retrying.",
        );
      return {
        status: "ok",
        message:
          "Created the named stash. Captured changes were removed from the checkout; ignored files were kept.",
      };
    }
    if (request.action === "restore") {
      await verifyStashRecovery(repository.run, request.commitId);
      await admit(repository, request);
      stashSuccess(
        await repository.run(["stash", "store", "--message", request.name, request.commitId]),
        "restoring the recovery copy to the stash list",
      );
      const after = await readStashes(repository.run);
      if (
        after.entries[0]?.commitId !== request.commitId ||
        after.entries.length !== snapshot.entries.length + 1
      )
        throw new Error(
          "The stash list changed during restoration. Refresh before retrying; the recovery copy remains.",
        );
      return {
        status: "ok",
        message:
          "Restored the recovery copy to the stash list. The recovery ref and checkout are unchanged.",
      };
    }
    const entry = selected(snapshot.entries, request);
    if (request.action === "drop") {
      await removeEntry(repository, request, snapshot.entries, entry);
      return {
        status: "ok",
        message:
          "Removed the stash entry. Its durable recovery copy is available below; the checkout is unchanged.",
      };
    }
    const status = await repository.run(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      1024 * 1024,
    );
    stashSuccess(status, "checking the checkout");
    if (status.stdout)
      throw new Error(
        "Apply and Pop require a clean checkout, including nonignored untracked files. Create a stash or commit your existing changes first.",
      );
    await preserveStashRecovery(repository.run, [entry]);
    await admit(repository, request);
    const applied = await repository.run(
      ["stash", "apply", ...(request.restoreIndex ? ["--index"] : []), entry.commitId],
      1024 * 1024,
    );
    if (applied.exitCode !== 0 || applied.timedOut || applied.outputTruncated) {
      const conflicts = await readStashConflicts(repository.run);
      return {
        status: conflicts.length ? "conflicts" : "failed",
        message: `Git could not fully apply the stash. The stash entry and recovery copy were kept. The checkout may contain partial changes; review it before retrying. ${applied.timedOut ? "Git timed out." : applied.outputTruncated ? "Git output exceeded its limit." : stashText(applied.stderr)}`,
      };
    }
    if (request.action === "pop") {
      try {
        await removeEntry(repository, request, snapshot.entries, entry);
      } catch (error) {
        return {
          status: "failed",
          message: `Changes were applied, but stash removal was not confirmed. Review the stash list and Recovery copies before retrying. ${error instanceof Error ? error.message : "Git failed."}`,
        };
      }
    }
    return {
      status: "ok",
      message:
        request.action === "pop"
          ? "Applied the stash and removed its list entry. A recovery copy is retained."
          : "Applied the stash. Its list entry and recovery copy are retained.",
    };
  }
  return {
    async getStashes(input: GitStashRequest) {
      const { workspacePath } = gitStashRequestSchema.parse(input);
      const repository = await resolve(workspacePath);
      return await serializeStashMutation(repository.commonDirectory, async () => {
        const snapshot = await readStashes(repository.run);
        const conflicts = await readStashConflicts(repository.run);
        return gitStashResultSchema.parse({
          repoRoot: repository.repoRoot,
          gitDirectory: repository.gitDirectory,
          repositoryId: repository.repositoryId,
          ...snapshot,
          ...(await listStashRecoveries(repository.run)),
          conflicts: conflicts.slice(0, GIT_STASH_MAX_ENTRIES),
          conflictsTruncated: conflicts.length > GIT_STASH_MAX_ENTRIES,
        });
      });
    },
    async getStashPreview(input: GitStashPreviewRequest) {
      const request = gitStashPreviewRequestSchema.parse(input);
      const repository = await resolve(request.workspacePath);
      const snapshot = await admit(repository, request);
      selected(snapshot.entries, request);
      return await previewStash(repository.run, request.commitId);
    },
    async mutateStash(input: GitStashMutationRequest) {
      const request = gitStashMutationRequestSchema.parse(input);
      const repository = await resolve(request.workspacePath);
      return await serializeStashMutation(repository.commonDirectory, async () => {
        try {
          return gitStashMutationResultSchema.parse(await mutate(repository, request));
        } finally {
          options.repo.invalidate(request.workspacePath);
        }
      });
    },
  };
}
