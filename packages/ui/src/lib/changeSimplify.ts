// Simplify changes (specs/simplify-changes.md; ledger row 1655): applying one accepted edit through
// the workspace's own file service (a remote workspace's file is written by its remote Host). The
// edit is applied to the file as it is now: the search text must still occur exactly once, and the
// write carries the version that was read, so a file that changed in between conflicts and nothing
// is written. Only a file the review covered can be written.
import { applyChangeSimplifyEdit, normalizeChangeReviewPath, type ChangeSimplifyEdit } from "@orvlet/shared/change-review";
import type {
  ReadWorkspaceTextFileResult,
  WorkspaceTextFileRequest,
  WriteWorkspaceTextFileRequest,
  WriteWorkspaceTextFileResult,
} from "@orvlet/shared";
import type { ReviewedFileRecord } from "@/lib/changeReview.js";

export interface ChangeSimplifyFileService {
  readWorkspaceTextFile(params: WorkspaceTextFileRequest): Promise<ReadWorkspaceTextFileResult>;
  writeWorkspaceTextFile(params: WriteWorkspaceTextFileRequest): Promise<WriteWorkspaceTextFileResult>;
}

export type ApplyChangeSimplifyOutcome = { ok: true } | { ok: false; message: string };

const REASONS: Record<"not-found" | "ambiguous" | "unchanged", string> = {
  "not-found": "The file no longer contains the code this edit replaces.",
  ambiguous: "The code this edit replaces now appears more than once in the file.",
  unchanged: "The edit does not change anything.",
};

/** The reviewed file an edit names, or undefined when the review did not cover it. */
export function findSimplifyEditFile(
  edit: Pick<ChangeSimplifyEdit, "path">,
  reviewed: readonly ReviewedFileRecord[],
): ReviewedFileRecord | undefined {
  const wanted = normalizeChangeReviewPath(edit.path);
  return reviewed.find((file) => normalizeChangeReviewPath(file.displayPath) === wanted);
}

/** The edit applied to the file's text, keeping CRLF line endings when the file uses them. */
export function applySimplifyEditToText(
  content: string,
  edit: Pick<ChangeSimplifyEdit, "search" | "replace">,
): { ok: true; text: string } | { ok: false; message: string } {
  const crlf = content.includes("\r\n");
  const normalized = crlf ? content.replace(/\r\n/gu, "\n") : content;
  const applied = applyChangeSimplifyEdit(normalized, edit);
  if (!applied.ok) return { ok: false, message: REASONS[applied.reason] };
  return { ok: true, text: crlf ? applied.text.replace(/\n/gu, "\r\n") : applied.text };
}

export async function applyChangeSimplifyEditToWorkspace(input: {
  fileService: ChangeSimplifyFileService;
  workspaceRoot: string;
  edit: ChangeSimplifyEdit;
  reviewed: readonly ReviewedFileRecord[];
}): Promise<ApplyChangeSimplifyOutcome> {
  const file = findSimplifyEditFile(input.edit, input.reviewed);
  if (!file) return { ok: false, message: "This edit names a file the review did not cover; it was not applied." };
  const read = await input.fileService.readWorkspaceTextFile({ workspaceRoot: input.workspaceRoot, path: file.changePath });
  if (read.status !== "ok") return { ok: false, message: read.message };
  const next = applySimplifyEditToText(read.content, input.edit);
  if (!next.ok) return next;
  const written = await input.fileService.writeWorkspaceTextFile({
    workspaceRoot: input.workspaceRoot,
    path: file.changePath,
    content: next.text,
    expectedSha256: read.version.sha256,
  });
  if (written.status === "saved") return { ok: true };
  if (written.status === "conflict") return { ok: false, message: "The file changed while the edit was applied; nothing was written. Try again." };
  return { ok: false, message: written.message };
}

export function formatSimplifySummary(count: number): string {
  return count === 0 ? "No simplifications proposed" : `${count} ${count === 1 ? "simplification" : "simplifications"} proposed`;
}
