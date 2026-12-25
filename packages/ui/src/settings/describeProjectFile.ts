// Settings → Git: the status line of a project instruction file (specs/commit-and-pr-instructions.md).
import type { GitProjectInstructionsFile } from "@orvlet/shared";

export function describeProjectFile(file: GitProjectInstructionsFile): string {
  switch (file.status) {
    case "used":
      return file.truncated ? "Used (cut at 4,000 characters)." : "Used.";
    case "missing":
      return "Not present.";
    case "untrusted":
      return "Present but ignored: this folder is not trusted (Settings → Hooks → Folder trust).";
    case "not-local":
      return "Not read: project files are used for local projects only.";
    case "invalid":
      return "Ignored: not a regular file inside the project.";
  }
}
