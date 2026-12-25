/**
 * The source-preserving repair planner of the LaTeX paper workspace (specs/latex-paper-workspace.md,
 * "Repair"): one diagnostic, one span, an existing replacement. Pure: the caller writes the file.
 */
import { resolveFigurePath, resolveInputPath, type PaperAnalysis, type PaperDiagnosticCode, type PaperSources } from "./latex-paper-project.js";

export const REPAIRABLE_CODES: ReadonlySet<PaperDiagnosticCode> = new Set([
  "undefined-citation",
  "undefined-reference",
  "missing-figure",
  "missing-input",
]);

export interface PaperRepairPlan {
  diagnosticId: string;
  file: string;
  start: number;
  end: number;
  oldText: string;
  replacement: string;
  line: number;
  oldLine: string;
  newLine: string;
  /** Full text after the repair. */
  after: string;
}

export class PaperRepairError extends Error {}

/** Plans the single-span edit for one repairable diagnostic (specs/latex-paper-workspace.md, "Repair"). */
export function planPaperRepair(
  sources: PaperSources,
  analysis: PaperAnalysis,
  diagnosticId: string,
  requested?: string,
): PaperRepairPlan {
  const diagnostic = analysis.diagnostics.find((item) => item.id === diagnosticId);
  if (!diagnostic) throw new PaperRepairError(`No diagnostic ${diagnosticId} in the current project. Run "orvlet paper check" for current ids.`);
  if (!REPAIRABLE_CODES.has(diagnostic.code) || !diagnostic.span) {
    throw new PaperRepairError(`Diagnostic ${diagnosticId} (${diagnostic.code}) is not repairable automatically; edit the source yourself.`);
  }
  if (sources.nonUtf8?.has(diagnostic.file)) {
    throw new PaperRepairError(`${diagnostic.file} is not valid UTF-8, so it cannot be rewritten without changing its other bytes; the repair was refused. Convert it to UTF-8 (for example with iconv) and run the check again.`);
  }
  const replacement = (requested ?? diagnostic.suggestions?.[0] ?? "").trim();
  if (!replacement) throw new PaperRepairError(`Diagnostic ${diagnosticId} has no suggestion; pass --to <value>.`);
  const valid = (() => {
    switch (diagnostic.code) {
      case "undefined-citation":
        return analysis.entries.some((entry) => entry.key === replacement);
      case "undefined-reference":
        return analysis.labels.some((label) => label.key === replacement);
      case "missing-figure":
        return resolveFigurePath(analysis.rootDir, analysis.graphicsPaths, replacement, sources.paths) !== undefined;
      case "missing-input":
        return resolveInputPath(analysis.rootDir, replacement, sources.paths) !== undefined;
      default:
        return false;
    }
  })();
  if (!valid) throw new PaperRepairError(`"${replacement}" is not an existing ${diagnostic.code === "undefined-citation" ? "bibliography key" : diagnostic.code === "undefined-reference" ? "label" : "project file"}; the repair was refused.`);
  if (/[{}%\\\n]/u.test(replacement)) throw new PaperRepairError("A replacement may not contain braces, %, backslashes or newlines.");
  const text = sources.files.get(diagnostic.file);
  const { start, end, text: oldText } = diagnostic.span;
  if (text === undefined || text.slice(start, end) !== oldText) throw new PaperRepairError(`${diagnostic.file} changed since it was analyzed; run the check again.`);
  const after = text.slice(0, start) + replacement + text.slice(end);
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEndOld = text.indexOf("\n", end);
  const oldLine = text.slice(lineStart, lineEndOld < 0 ? text.length : lineEndOld);
  const lineEndNew = after.indexOf("\n", start + replacement.length);
  const newLine = after.slice(lineStart, lineEndNew < 0 ? after.length : lineEndNew);
  return { diagnosticId, file: diagnostic.file, start, end, oldText, replacement, line: diagnostic.line, oldLine, newLine, after };
}

/** True when `after` equals `before` with exactly [start, end) replaced by `replacement`. */
export function isSingleSpanEdit(before: string, after: string, start: number, end: number, replacement: string): boolean {
  return after.length === before.length - (end - start) + replacement.length &&
    after.slice(0, start) === before.slice(0, start) &&
    after.slice(start, start + replacement.length) === replacement &&
    after.slice(start + replacement.length) === before.slice(end);
}
