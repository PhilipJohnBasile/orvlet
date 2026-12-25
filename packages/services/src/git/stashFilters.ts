import { stashSuccess, type StashRun } from "./stashRepository.js";

/** Ignore unused global filter definitions, but refuse conversions that can execute helpers. */
export async function assertNoStashFilters(run: StashRun, commitId?: string): Promise<void> {
  // check-attr uses these words for sentinels and literal driver names alike.
  const ambiguous = await run([
    "config",
    "--null",
    "--get-regexp",
    "^filter\\.(set|unset|unspecified)\\.(process|clean|smudge)$",
  ]);
  if (
    ambiguous.timedOut ||
    ambiguous.outputTruncated ||
    (ambiguous.exitCode !== 0 && ambiguous.exitCode !== 1)
  )
    stashSuccess(ambiguous, "checking ambiguous Git filter definitions");
  if (
    ambiguous.stdout.split("\0").some((record) => {
      const separator = record.indexOf("\n");
      return separator >= 0 && record.slice(separator + 1).length > 0;
    })
  )
    throw new Error(
      "Git defines an ambiguous reserved filter driver (set, unset or unspecified). Use Git directly for this stash; external filter helpers are not executed here.",
    );
  const listed = await run(
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    1024 * 1024,
  );
  stashSuccess(listed, "checking paths for external Git filters");
  const paths = new Set(listed.stdout.split("\0").filter(Boolean));
  const sourceTrees = commitId ? [commitId, `${commitId}^2`] : [];
  if (commitId) {
    const tree = await run(["ls-tree", "-r", "--name-only", "-z", commitId], 1024 * 1024);
    stashSuccess(tree, "checking stash paths for external Git filters");
    for (const path of tree.stdout.split("\0").filter(Boolean)) paths.add(path);
    // The optional third parent holds untracked files, including possible new attributes.
    const third = await run(["rev-parse", "--verify", `${commitId}^3`]);
    if (third.timedOut || third.outputTruncated)
      stashSuccess(third, "checking untracked stash paths");
    if (third.exitCode === 0) {
      sourceTrees.push(`${commitId}^3`);
      const untracked = await run(
        ["ls-tree", "-r", "--name-only", "-z", third.stdout.trim()],
        1024 * 1024,
      );
      stashSuccess(untracked, "checking untracked stash paths");
      for (const path of untracked.stdout.split("\0").filter(Boolean)) paths.add(path);
    }
  }
  if (paths.size > 10_000)
    throw new Error(
      "This checkout exceeds the 10,000-path stash filter check. Use Git directly to create or apply this stash.",
    );
  const all = [...paths];
  for (const source of [[], ["--cached"], ...sourceTrees.map((tree) => [`--source=${tree}`])]) {
    for (let start = 0; start < all.length; start += 100) {
      const result = await run(
        ["check-attr", ...source, "-z", "filter", "--", ...all.slice(start, start + 100)],
        1024 * 1024,
      );
      stashSuccess(result, "checking active Git filter attributes");
      const fields = result.stdout.split("\0");
      if (fields.pop() !== "" || fields.length % 3 !== 0)
        throw new Error(
          "Git returned incomplete filter attributes. No stash mutation was attempted.",
        );
      for (let index = 2; index < fields.length; index += 3) {
        if (!["unspecified", "unset", "set"].includes(fields[index]!))
          throw new Error(
            "A path uses a Git filter. Use Git directly to create or apply this stash; Orvlet does not execute external filter helpers.",
          );
      }
    }
  }
}
