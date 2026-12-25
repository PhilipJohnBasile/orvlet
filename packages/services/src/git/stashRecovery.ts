import {
  GIT_STASH_MAX_ENTRIES,
  gitStashObjectIdSchema,
  type GitStashEntry,
  type GitStashRecovery,
} from "@orvlet/shared";
import { stashSuccess, stashText, type StashRun } from "./stashRepository.js";

const PREFIX = "refs/orvlet/stash-recovery/";
export async function verifyStashRecovery(run: StashRun, commitId: string): Promise<void> {
  const result = await run([
    "for-each-ref",
    "--format=%(objectname)%00%(refname)%00%(symref)",
    `${PREFIX}${commitId}`,
  ]);
  stashSuccess(result, "checking the recovery copy");
  if (result.stdout !== `${commitId}\0${PREFIX}${commitId}\0\n`)
    throw new Error("The recovery ref is missing or changed. Refresh; no stash entry was removed.");
}

/** Ordinary refs keep stash objects reachable across restart and garbage collection. */
export async function preserveStashRecovery(
  run: StashRun,
  entries: readonly GitStashEntry[],
): Promise<void> {
  for (const commitId of new Set(entries.map((entry) => entry.commitId))) {
    const result = await run([
      "update-ref",
      "--no-deref",
      "--create-reflog",
      "-m",
      "Orvlet stash recovery copy",
      `${PREFIX}${commitId}`,
      commitId,
      "0".repeat(commitId.length),
    ]);
    if (result.exitCode !== 0 && !result.timedOut && !result.outputTruncated) {
      // A preexisting copy is acceptable only if it is a direct ref to exactly this object.
      await verifyStashRecovery(run, commitId);
    } else stashSuccess(result, "preserving stash recovery copies (no entry was removed)");
  }
}

export async function listStashRecoveries(run: StashRun) {
  const result = await run(
    [
      "for-each-ref",
      `--count=${GIT_STASH_MAX_ENTRIES + 1}`,
      "--format=%(objectname)%00%(refname)%00%(subject)%00%(symref)",
      PREFIX,
    ],
    1024 * 1024,
  );
  stashSuccess(result, "reading stash recovery copies");
  const recoveries: GitStashRecovery[] = [];
  for (const line of result.stdout.split("\n").filter(Boolean)) {
    const [commitId, ref, subject, symref, ...extra] = line.split("\0");
    if (
      !gitStashObjectIdSchema.safeParse(commitId).success ||
      ref !== `${PREFIX}${commitId}` ||
      symref !== "" ||
      extra.length
    )
      throw new Error(
        "A stash recovery ref is malformed or changed. Inspect refs/orvlet/stash-recovery with Git.",
      );
    recoveries.push({ commitId: commitId!, message: stashText(subject ?? "") });
  }
  return {
    recoveries: recoveries.slice(0, GIT_STASH_MAX_ENTRIES),
    recoveriesTruncated: recoveries.length > GIT_STASH_MAX_ENTRIES,
  };
}
