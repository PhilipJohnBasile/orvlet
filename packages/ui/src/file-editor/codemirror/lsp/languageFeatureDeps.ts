// What the language features of one editor need from the app (specs/file-editor.md, "Language
// intelligence"): navigation to other files, reading and writing files through the Host, the
// confirmation for edits outside the open file, and "Fix with agent".
import { Facet } from "@codemirror/state";

export interface DiagnosticFixRequest {
  /** Absolute path of the file. */
  path: string;
  line: number;
  column: number;
  severity: "error" | "warning" | "info" | "hint";
  source?: string;
  code?: string;
  message: string;
  /** The lines around the problem, as "N: text". */
  excerpt: string;
}

export interface OtherFilesConfirmation {
  title: string;
  /** Absolute paths that would be written. */
  files: string[];
  /** File operations the edit asked for that are never performed. */
  unsupported: string[];
}

export type FileWriteOutcome = "saved" | "conflict" | "failed";

export interface LanguageFeatureDeps {
  workspacePath: string;
  /** Absolute path of the edited file. */
  filePath: string;
  openFile(path: string, line: number, column?: number): void;
  readFile(path: string): Promise<{ content: string; sha256: string } | { error: string }>;
  writeFile(path: string, content: string, expectedSha256: string): Promise<FileWriteOutcome>;
  hasUnsavedDraft(path: string): boolean;
  confirmOtherFiles(confirmation: OtherFilesConfirmation): Promise<boolean>;
  /** Null when there is no task to ask (the button is disabled with a reason). */
  fixWithAgent: ((request: DiagnosticFixRequest) => Promise<boolean>) | null;
  report(message: string, tone: "info" | "error"): void;
}

export const languageFeatureDeps = Facet.define<LanguageFeatureDeps, LanguageFeatureDeps | null>({
  combine: (values) => values[0] ?? null,
});
