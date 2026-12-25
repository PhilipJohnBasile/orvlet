/**
 * Live TeX preview of a standalone `.tex` file (specs/file-editor.md, "Live TeX preview", row 1792):
 * the contract between the renderer and the Host that owns the workspace, and the pure parsing of a
 * TeX log into diagnostics. The Host compiles the editor's draft with a locally installed TeX engine;
 * nothing is downloaded or uploaded.
 */
import { z } from "zod";
import { WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES } from "./workspaceTextFileEdit.js";

/** Engines the Host looks for, in order. Tectonic only runs from its local cache. */
export const TEX_ENGINE_NAMES = ["latexmk", "pdflatex", "xelatex", "lualatex", "tectonic"] as const;
export type TexEngineName = (typeof TEX_ENGINE_NAMES)[number];

export const TEX_COMPILE_TIMEOUT_MS = 60_000;
export const TEX_COMPILE_MAX_PDF_BYTES = 25 * 1024 * 1024;
export const TEX_COMPILE_LOG_TAIL_CHARS = 16_000;
export const TEX_COMPILE_MAX_DIAGNOSTICS = 100;

export const texCompileRequestSchema = z
  .object({
    workspaceRoot: z.string().min(1).max(4096),
    workspaceIdentity: z.string().max(4096).optional(),
    /** Absolute path of the `.tex` file inside the workspace; its folder resolves `\input` and figures. */
    path: z.string().min(1).max(4096),
    /** The editor's draft (not necessarily saved). */
    content: z.string().max(WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES),
    /** Caller-chosen id; a newer compile of the same file stops an older one. */
    requestId: z.string().min(1).max(128),
  })
  .strict();
export type TexCompileRequest = z.infer<typeof texCompileRequestSchema>;

export interface TexDiagnostic {
  severity: "error" | "warning";
  message: string;
  /** 1-based line in the compiled file when the log names one. */
  line?: number;
}

export type TexCompileResult =
  | { status: "ok"; engine: TexEngineName; pdfBase64: string; pdfBytes: number; warnings: TexDiagnostic[]; durationMs: number }
  | { status: "failed"; engine: TexEngineName; diagnostics: TexDiagnostic[]; logTail: string; durationMs: number }
  | { status: "no-engine"; message: string }
  | { status: "timed-out"; engine: TexEngineName; message: string }
  | { status: "cancelled" }
  | { status: "refused"; message: string };

/**
 * Errors and warnings from a TeX log. Handles `file:line: message` (with -file-line-error) and the
 * classic `! message` followed by `l.<line> ...`, plus `LaTeX Warning:` lines. At most 100 entries.
 */
export function parseTexDiagnostics(log: string): TexDiagnostic[] {
  const lines = log.replace(/\r\n?/gu, "\n").split("\n");
  const found: TexDiagnostic[] = [];
  const push = (diagnostic: TexDiagnostic) => {
    if (found.length < TEX_COMPILE_MAX_DIAGNOSTICS) found.push(diagnostic);
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const fileLine = /^(?:\.\/)?[^\s:][^:\n]*\.(?:tex|sty|cls|bbl|aux):(\d+):\s*(.+)$/u.exec(line);
    if (fileLine) {
      push({ severity: "error", message: fileLine[2]!.trim(), line: Number(fileLine[1]) });
      continue;
    }
    const bang = /^!\s*(.+)$/u.exec(line);
    if (bang) {
      let at: number | undefined;
      for (let look = index + 1; look < Math.min(lines.length, index + 8); look += 1) {
        const where = /^l\.(\d+)\b/u.exec(lines[look]!);
        if (where) {
          at = Number(where[1]);
          break;
        }
      }
      push({ severity: "error", message: bang[1]!.trim(), ...(at !== undefined ? { line: at } : {}) });
      continue;
    }
    const warning = /^(?:LaTeX|Package [\w-]+|Class [\w-]+) Warning:\s*(.+?)(?:\s+on input line (\d+))?\.?$/u.exec(line);
    if (warning) push({ severity: "warning", message: warning[1]!.trim(), ...(warning[2] ? { line: Number(warning[2]) } : {}) });
    const tectonic = /^(error|warning):\s*(.+)$/u.exec(line);
    if (tectonic) push({ severity: tectonic[1] as "error" | "warning", message: tectonic[2]!.trim() });
  }
  // The same error is often printed twice (file-line-error and the classic form): keep the first.
  const seen = new Set<string>();
  return found.filter((diagnostic) => {
    const key = `${diagnostic.severity}\0${diagnostic.line ?? ""}\0${diagnostic.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The last characters of a log, cut at a line boundary. */
export function texLogTail(log: string, max = TEX_COMPILE_LOG_TAIL_CHARS): string {
  if (log.length <= max) return log;
  const cut = log.slice(log.length - max);
  const newline = cut.indexOf("\n");
  return newline >= 0 ? cut.slice(newline + 1) : cut;
}

export function isTexFileName(name: string): boolean {
  return /\.tex$/iu.test(name);
}
