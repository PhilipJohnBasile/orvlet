import { isIdeRelativePath } from "@orvlet/shared/ide-context";
import { isSecretFilePath } from "@orvlet/shared/secret-file-paths";

export interface IdeTaskDiffFile {
  path: string;
  additions: number;
  deletions: number;
  patch: string;
}

export interface IdeTaskDiffResult {
  taskId: string;
  title: string;
  files: IdeTaskDiffFile[];
  omittedFiles: number;
  olderRowsOmitted: boolean;
}

export interface IdeTaskDiffDocument {
  title: string;
  language: "diff";
  content: string;
  visibleFiles: number;
  omittedFiles: number;
}

const MAX_PATCH_CHARS = 5_000;

/** Builds a read-only VS Code diff-language document from the task's bounded bridge response. */
export function taskDiffDocument(result: IdeTaskDiffResult): IdeTaskDiffDocument {
  const sections: string[] = [];
  let omittedFiles = result.omittedFiles;

  for (const file of result.files) {
    if (!isIdeRelativePath(file.path) || isSecretFilePath(file.path) || file.patch.length > MAX_PATCH_CHARS) {
      omittedFiles += 1;
      continue;
    }
    sections.push(
      [
        `diff -- ${file.path} (+${file.additions} -${file.deletions})`,
        `--- a/${file.path}`,
        `+++ b/${file.path}`,
        file.patch,
      ].join("\n"),
    );
  }

  const notes = [
    `Orvlet task: ${result.title}`,
    `Task ID: ${result.taskId}`,
    ...(result.olderRowsOmitted ? ["Only diff rows in the task's loaded history are shown; older rows were omitted."] : []),
    ...(omittedFiles ? [`${omittedFiles} diff file(s) were omitted by safety or size limits.`] : []),
  ];
  return {
    title: `Orvlet: ${result.title} diff`,
    language: "diff",
    content: [...notes, "", ...sections].join("\n"),
    visibleFiles: sections.length,
    omittedFiles,
  };
}

/** URI scheme of the read-only task diff documents, served by a text document content provider. */
export const TASK_DIFF_SCHEME = "orvlet-diff";
const MAX_KEPT_DOCUMENTS = 20;

/**
 * In-memory contents of opened task diff documents, keyed by the URI path the provider serves.
 * A content provider's document cannot be edited or saved in VS Code, so the diff is read-only and
 * closing it never asks to save. The path ends in `.diff`, so VS Code gives it the diff language.
 * Only the most recent documents are kept; an evicted one shows a short notice instead.
 */
export class TaskDiffContents {
  private readonly contents = new Map<string, string>();
  private sequence = 0;

  /** Stores the document and returns the URI path to open. */
  add(taskId: string, document: IdeTaskDiffDocument): string {
    this.sequence += 1;
    const name = document.title.replace(/[^A-Za-z0-9 ._-]+/gu, "-").trim().slice(0, 80) || "Orvlet task diff";
    const path = `/${encodeURIComponent(taskId)}/${this.sequence}/${name}.diff`;
    this.contents.set(path, document.content);
    while (this.contents.size > MAX_KEPT_DOCUMENTS) {
      const oldest = this.contents.keys().next().value;
      if (oldest === undefined) break;
      this.contents.delete(oldest);
    }
    return path;
  }

  get(path: string): string {
    return this.contents.get(path) ?? "This Orvlet task diff is no longer available. Run Review Orvlet task diff again.";
  }
}
