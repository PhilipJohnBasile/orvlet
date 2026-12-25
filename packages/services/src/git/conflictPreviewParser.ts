import {
  GIT_CONFLICT_PREVIEW_MAX_PATHS,
  gitConflictPreviewObjectIdSchema,
  type GitConflictPreviewResult,
} from "@orvlet/shared";
import { gitLocalText } from "./gitLocalRepository.js";

/** --write-tree --messages --name-only -z: tree, paths, empty separator, counted messages. */
export function parseGitConflictPreview(
  stdout: string,
  exitCode: number,
): Pick<GitConflictPreviewResult, "status" | "conflicts" | "messages"> {
  if (exitCode !== 0 && exitCode !== 1) throw new Error("Git did not return a merge result.");
  const fields = stdout.split("\0");
  if (fields.pop() !== "" || !gitConflictPreviewObjectIdSchema.safeParse(fields.shift()).success)
    throw new Error("Git returned an incomplete merge preview.");
  const conflicts: string[] = [];
  while (fields.length && fields[0] !== "") {
    const path = fields.shift()!;
    if (!path || path.length > 16_384 || conflicts.length >= GIT_CONFLICT_PREVIEW_MAX_PATHS)
      throw new Error("The merge preview exceeds its path limit.");
    conflicts.push(path);
  }
  if (fields.shift() !== "") throw new Error("Git returned an incomplete merge preview separator.");
  const messages: GitConflictPreviewResult["messages"] = [];
  while (fields.length) {
    const rawCount = fields.shift()!;
    if (!/^\d+$/u.test(rawCount))
      throw new Error("Git returned a malformed merge preview message.");
    const count = Number(rawCount);
    if (
      count > GIT_CONFLICT_PREVIEW_MAX_PATHS ||
      fields.length < count + 2 ||
      messages.length >= GIT_CONFLICT_PREVIEW_MAX_PATHS
    )
      throw new Error("Git returned an incomplete or oversized merge preview message.");
    const paths = fields.splice(0, count);
    if (paths.some((path) => !path || path.length > 16_384))
      throw new Error("Git returned an invalid merge preview path.");
    const kind = gitLocalText(fields.shift()!).slice(0, 200);
    const text = gitLocalText(fields.shift()!);
    messages.push({ kind, text, paths });
  }
  if (exitCode === 0 && conflicts.length)
    throw new Error("Git returned inconsistent clean-merge metadata.");
  return { status: exitCode === 0 ? "clean" : "conflicts", conflicts, messages };
}
