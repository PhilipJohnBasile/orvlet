import {
  GIT_STASH_PREVIEW_BYTES,
  gitStashObjectIdSchema,
  gitStashPreviewSchema,
  type GitStashPreview,
} from "@orvlet/shared";
import { stashSuccess, type StashRun } from "./stashRepository.js";

export async function previewStash(run: StashRun, commitId: string): Promise<GitStashPreview> {
  const object = await run(["cat-file", "-p", commitId]);
  stashSuccess(object, "reading the selected stash object");
  const header = object.stdout.split("\n\n", 1)[0]!;
  const parents = header
    .split("\n")
    .filter((line) => line.startsWith("parent "))
    .map((line) => gitStashObjectIdSchema.parse(line.slice(7)));
  if (parents.length < 2 || parents.length > 3)
    throw new Error("The selected object is not a supported stash commit.");
  const flags = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--no-prefix",
    "--patch",
  ];
  const sections: GitStashPreview["sections"] = [];
  for (const kind of ["staged", "unstaged", "untracked"] as const) {
    if (kind === "untracked" && !parents[2]) {
      sections.push({ kind, patch: "", truncated: false });
      continue;
    }
    const args =
      kind === "untracked"
        ? ["diff-tree", "-r", "--root", "--no-commit-id", ...flags, parents[2]!, "--"]
        : [
            "diff",
            ...flags,
            kind === "staged" ? parents[0]! : parents[1]!,
            kind === "staged" ? parents[1]! : commitId,
            "--",
          ];
    const result = await run(args, GIT_STASH_PREVIEW_BYTES);
    if (result.timedOut || !result.outputTruncated)
      stashSuccess(result, `previewing ${kind} changes`);
    // Keep line formatting but remove other terminal controls. The UI renders plain text.
    const patch = result.stdout
      // eslint-disable-next-line no-control-regex -- Untrusted patch bytes must not contain terminal controls.
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, " ")
      .slice(0, GIT_STASH_PREVIEW_BYTES);
    sections.push({ kind, patch, truncated: result.outputTruncated });
  }
  return gitStashPreviewSchema.parse({ commitId, sections });
}
