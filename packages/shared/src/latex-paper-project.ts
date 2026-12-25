/**
 * Multi-file LaTeX project analysis for the paper workspace (specs/latex-paper-workspace.md):
 * comment masking, the include graph, labels, references, citations, figures, balance checks,
 * diagnostics and the source-preserving repair planner. Pure: the caller loads the files.
 */
import { posix } from "node:path";
import { lineColumnAt, parseBibtex, type BibEntry } from "./latex-paper-bibtex.js";
import { maskLatex, nearestKeys, readArguments, splitKeys } from "./latex-paper-scan.js";

export { editDistance, maskLatex, nearestKeys, readArguments } from "./latex-paper-scan.js";

export type PaperDiagnosticCode =
  | "missing-input"
  | "include-cycle"
  | "missing-bibliography"
  | "missing-figure"
  | "undefined-citation"
  | "undefined-reference"
  | "duplicate-label"
  | "duplicate-bib-key"
  | "bib-parse"
  | "unbalanced-environment"
  | "unbalanced-braces"
  | "unknown-math-command"
  | "non-utf8-source"
  | "unused-bib-entry";

export type PaperSeverity = "error" | "warning" | "info";

export interface PaperDiagnostic {
  id: string;
  code: PaperDiagnosticCode;
  severity: PaperSeverity;
  file: string;
  line: number;
  column: number;
  message: string;
  /** The exact key or path token, for repairable diagnostics. */
  span?: { start: number; end: number; text: string };
  suggestions?: string[];
}

export interface PaperSources {
  /** Root file, relative posix path inside the project. */
  root: string;
  /** Loaded text files (`.tex`, `.bib`, ...) by relative posix path. */
  files: ReadonlyMap<string, string>;
  /** Every file path in the project, text or binary. */
  paths: ReadonlySet<string>;
  /**
   * Loaded text files whose bytes are not valid UTF-8, with the position of the first invalid byte.
   * Their `files` text is a lossy decoding: they can be analyzed and rendered, never repaired.
   */
  nonUtf8?: ReadonlyMap<string, { line: number; column: number }>;
}

export interface PaperToken {
  file: string;
  start: number;
  end: number;
  line: number;
  column: number;
  key: string;
  command: string;
}

export interface PaperFigure extends PaperToken {
  resolved?: string;
}

export interface PaperAnalysis {
  root: string;
  rootDir: string;
  /** `.tex` files in depth-first inclusion order, each once. */
  texFiles: string[];
  bibFiles: string[];
  entries: BibEntry[];
  labels: PaperToken[];
  references: PaperToken[];
  citations: PaperToken[];
  figures: PaperFigure[];
  nociteAll: boolean;
  graphicsPaths: string[];
  /** Comment-masked text of each analyzed `.tex` file (same length as the source). */
  masked: Map<string, string>;
  diagnostics: PaperDiagnostic[];
}

const INPUT_COMMANDS = new Set(["input", "include", "subfile"]);
const REF_COMMANDS = new Set(["ref", "eqref", "autoref", "cref", "Cref", "pageref", "nameref"]);
const CITE_COMMANDS = new Set([
  "cite", "citep", "citet", "citealp", "citeauthor", "citeyear", "parencite", "textcite", "autocite", "footcite", "nocite",
]);
export const FIGURE_EXTENSIONS = ["", ".pdf", ".png", ".jpg", ".jpeg", ".eps", ".svg"];

const SEVERITY: Record<PaperDiagnosticCode, PaperSeverity> = {
  "missing-input": "error",
  "include-cycle": "error",
  "missing-bibliography": "error",
  "missing-figure": "error",
  "undefined-citation": "error",
  "undefined-reference": "error",
  "duplicate-label": "error",
  "duplicate-bib-key": "error",
  "bib-parse": "error",
  "unbalanced-environment": "error",
  "unbalanced-braces": "error",
  "unknown-math-command": "warning",
  "non-utf8-source": "warning",
  "unused-bib-entry": "info",
};

export function makeDiagnostic(
  code: PaperDiagnosticCode,
  file: string,
  position: { line: number; column: number },
  message: string,
  extra: Pick<PaperDiagnostic, "span" | "suggestions"> = {},
): PaperDiagnostic {
  return {
    id: `${code}@${file}:${position.line}:${position.column}`,
    code,
    severity: SEVERITY[code],
    file,
    line: position.line,
    column: position.column,
    message,
    ...(extra.span ? { span: extra.span } : {}),
    ...(extra.suggestions && extra.suggestions.length > 0 ? { suggestions: extra.suggestions } : {}),
  };
}

function normalizeInside(rootDir: string, written: string): string | undefined {
  const joined = posix.normalize(posix.join(rootDir, written.trim()));
  if (joined.startsWith("../") || joined === ".." || posix.isAbsolute(joined)) return undefined;
  return joined;
}

export function resolveInputPath(rootDir: string, written: string, paths: ReadonlySet<string>): string | undefined {
  const base = normalizeInside(rootDir, written);
  if (!base) return undefined;
  if (posix.extname(base) === ".tex" && paths.has(base)) return base;
  if (paths.has(`${base}.tex`)) return `${base}.tex`;
  return paths.has(base) && posix.extname(base) !== "" ? base : undefined;
}

export function resolveFigurePath(
  rootDir: string,
  graphicsPaths: readonly string[],
  written: string,
  paths: ReadonlySet<string>,
): string | undefined {
  for (const directory of ["", ...graphicsPaths]) {
    for (const extension of FIGURE_EXTENSIONS) {
      const candidate = normalizeInside(rootDir, posix.join(directory, `${written.trim()}${extension}`));
      if (candidate && paths.has(candidate)) return candidate;
    }
  }
  return undefined;
}

const stem = (path: string) => posix.basename(path, posix.extname(path));

/** Analyzes the project from its root file (specs/latex-paper-workspace.md, "Analysis"). */
export function analyzePaper(sources: PaperSources): PaperAnalysis {
  const rootDir = posix.dirname(sources.root) === "." ? "" : posix.dirname(sources.root);
  const analysis: PaperAnalysis = {
    root: sources.root,
    rootDir,
    texFiles: [],
    bibFiles: [],
    entries: [],
    labels: [],
    references: [],
    citations: [],
    figures: [],
    nociteAll: false,
    graphicsPaths: [],
    masked: new Map(),
    diagnostics: [],
  };
  const diagnostics = analysis.diagnostics;
  const visiting: string[] = [];
  const pendingFigures: PaperFigure[] = [];
  const bibTokens: PaperToken[] = [];

  const visit = (file: string) => {
    const text = sources.files.get(file);
    if (text === undefined) return;
    visiting.push(file);
    analysis.texFiles.push(file);
    const masked = maskLatex(text);
    analysis.masked.set(file, masked);
    const environments: { name: string; start: number }[] = [];
    const braces: number[] = [];
    const commandPattern = /\\([A-Za-z]+)(\*?)|\\.|[{}]/gsu;
    let match: RegExpExecArray | null;
    while ((match = commandPattern.exec(masked)) !== null) {
      const token = match[0];
      if (token === "{") {
        braces.push(match.index);
        continue;
      }
      if (token === "}") {
        if (braces.length === 0) {
          diagnostics.push(makeDiagnostic("unbalanced-braces", file, lineColumnAt(text, match.index), "Unmatched closing brace }."));
        } else braces.pop();
        continue;
      }
      const name = match[1];
      if (!name) continue;
      const position = (offset: number) => lineColumnAt(text, offset);
      const tokenAt = (command: string, key: string, start: number, end: number): PaperToken => ({ file, start, end, ...position(start), key, command });
      if (INPUT_COMMANDS.has(name) || name === "bibliography" || name === "addbibresource" || name === "graphicspath" ||
          name === "includegraphics" || name === "label" || REF_COMMANDS.has(name) || CITE_COMMANDS.has(name) ||
          name === "begin" || name === "end") {
        const args = readArguments(masked, commandPattern.lastIndex, CITE_COMMANDS.has(name) ? 2 : 1);
        const required = args.required;
        if (!required) continue;
        // Arguments are consumed here, so their braces are balanced by construction; nested
        // braces inside them are still scanned when the regex resumes inside the argument.
        braces.push(required.start - 1);
        commandPattern.lastIndex = required.start;
        const value = required.value;
        if (INPUT_COMMANDS.has(name)) {
          const resolved = resolveInputPath(rootDir, value, sources.paths);
          if (!resolved) {
            const candidates = [...sources.paths].filter((path) => path.endsWith(".tex") && stem(path) === stem(value.trim()));
            diagnostics.push(
              makeDiagnostic("missing-input", file, position(required.start), `Included file "${value.trim()}" does not exist in the project.`, {
                span: { start: required.start, end: required.end, text: value },
                suggestions: candidates.map((path) => posix.relative(rootDir || ".", path).replace(/\.tex$/u, "")),
              }),
            );
          } else if (visiting.includes(resolved)) {
            diagnostics.push(makeDiagnostic("include-cycle", file, position(required.start), `Including "${resolved}" again forms a cycle: ${[...visiting, resolved].join(" -> ")}.`));
          } else if (!analysis.texFiles.includes(resolved)) {
            visit(resolved);
          }
        } else if (name === "bibliography" || name === "addbibresource") {
          for (const item of name === "bibliography" ? splitKeys(value, required.start) : [{ key: value.trim(), start: required.start, end: required.end }]) {
            const written = name === "bibliography" && posix.extname(item.key) !== ".bib" ? `${item.key}.bib` : item.key;
            const resolved = normalizeInside(rootDir, written);
            bibTokens.push(tokenAt(name, resolved ?? written, item.start, item.end));
          }
        } else if (name === "graphicspath") {
          for (const group of value.matchAll(/\{([^{}]*)\}/gu)) {
            const directory = (group[1] ?? "").trim();
            if (directory && !analysis.graphicsPaths.includes(directory)) analysis.graphicsPaths.push(directory);
          }
        } else if (name === "includegraphics") {
          pendingFigures.push({ ...tokenAt(name, value.trim(), required.start + (value.length - value.trimStart().length), required.start + value.trimEnd().length) });
        } else if (name === "label") {
          analysis.labels.push(tokenAt(name, value.trim(), required.start, required.end));
        } else if (REF_COMMANDS.has(name)) {
          for (const item of splitKeys(value, required.start)) analysis.references.push(tokenAt(name, item.key, item.start, item.end));
        } else if (CITE_COMMANDS.has(name)) {
          for (const item of splitKeys(value, required.start)) {
            if (name === "nocite" && item.key === "*") analysis.nociteAll = true;
            else analysis.citations.push(tokenAt(name, item.key, item.start, item.end));
          }
        } else if (name === "begin") {
          environments.push({ name: value.trim(), start: match.index });
        } else if (name === "end") {
          const open = environments.pop();
          if (!open) {
            diagnostics.push(makeDiagnostic("unbalanced-environment", file, position(match.index), `\\end{${value.trim()}} has no matching \\begin.`));
          } else if (open.name !== value.trim()) {
            diagnostics.push(makeDiagnostic("unbalanced-environment", file, position(match.index), `\\end{${value.trim()}} closes \\begin{${open.name}} from line ${position(open.start).line}.`));
          }
        }
      }
    }
    for (const open of environments) {
      diagnostics.push(makeDiagnostic("unbalanced-environment", file, lineColumnAt(text, open.start), `\\begin{${open.name}} is never closed in this file.`));
    }
    for (const offset of braces) {
      diagnostics.push(makeDiagnostic("unbalanced-braces", file, lineColumnAt(text, offset), "Unmatched opening brace {."));
    }
    visiting.pop();
  };

  visit(sources.root);

  for (const figure of pendingFigures) {
    const resolved = resolveFigurePath(rootDir, analysis.graphicsPaths, figure.key, sources.paths);
    if (resolved) {
      analysis.figures.push({ ...figure, resolved });
      continue;
    }
    analysis.figures.push(figure);
    const wanted = stem(figure.key);
    const candidates = [...sources.paths]
      .filter((path) => stem(path) === wanted && FIGURE_EXTENSIONS.includes(posix.extname(path).toLowerCase()) && posix.extname(path) !== "")
      .map((path) => posix.relative(rootDir || ".", path));
    diagnostics.push(
      makeDiagnostic("missing-figure", figure.file, figure, `Figure "${figure.key}" was not found (tried ${FIGURE_EXTENSIONS.filter(Boolean).join(", ")} in ${["root", ...analysis.graphicsPaths].join(", ")}).`, {
        span: { start: figure.start, end: figure.end, text: figure.key },
        suggestions: candidates,
      }),
    );
  }

  let macros = new Map<string, string>();
  const seenKeys = new Map<string, BibEntry>();
  for (const token of bibTokens) {
    if (analysis.bibFiles.includes(token.key)) continue;
    const text = sources.files.get(token.key);
    if (text === undefined) {
      diagnostics.push(makeDiagnostic("missing-bibliography", token.file, token, `Bibliography "${token.key}" does not exist in the project.`));
      continue;
    }
    analysis.bibFiles.push(token.key);
    const parsed = parseBibtex(token.key, text, macros);
    macros = new Map(macros);
    for (const error of parsed.errors) diagnostics.push(makeDiagnostic("bib-parse", error.file, error, error.message));
    for (const entry of parsed.entries) {
      const previous = seenKeys.get(entry.key);
      if (previous) {
        diagnostics.push(makeDiagnostic("duplicate-bib-key", entry.file, entry, `Bibliography key "${entry.key}" is already defined at ${previous.file}:${previous.line}.`));
        continue;
      }
      seenKeys.set(entry.key, entry);
      analysis.entries.push(entry);
    }
  }

  const labelSeen = new Map<string, PaperToken>();
  for (const label of analysis.labels) {
    const previous = labelSeen.get(label.key);
    if (previous) diagnostics.push(makeDiagnostic("duplicate-label", label.file, label, `Label "${label.key}" is already defined at ${previous.file}:${previous.line}.`));
    else labelSeen.set(label.key, label);
  }
  for (const reference of analysis.references) {
    if (labelSeen.has(reference.key)) continue;
    diagnostics.push(
      makeDiagnostic("undefined-reference", reference.file, reference, `Reference "${reference.key}" (\\${reference.command}) is not defined by any \\label.`, {
        span: { start: reference.start, end: reference.end, text: reference.key },
        suggestions: nearestKeys(reference.key, labelSeen.keys()),
      }),
    );
  }
  const cited = new Set<string>();
  for (const citation of analysis.citations) {
    cited.add(citation.key);
    if (seenKeys.has(citation.key)) continue;
    diagnostics.push(
      makeDiagnostic("undefined-citation", citation.file, citation, `Citation "${citation.key}" is not in ${analysis.bibFiles.length > 0 ? analysis.bibFiles.join(", ") : "any loaded bibliography"}.`, {
        span: { start: citation.start, end: citation.end, text: citation.key },
        suggestions: nearestKeys(citation.key, seenKeys.keys()),
      }),
    );
  }
  for (const [file, position] of sources.nonUtf8 ?? []) {
    diagnostics.push(
      makeDiagnostic("non-utf8-source", file, position, `${file} is not valid UTF-8 (first invalid byte here); it is shown with replacement characters and cannot be repaired automatically. Convert it to UTF-8 first.`),
    );
  }
  if (!analysis.nociteAll) {
    for (const entry of analysis.entries) {
      if (!cited.has(entry.key)) diagnostics.push(makeDiagnostic("unused-bib-entry", entry.file, entry, `Bibliography entry "${entry.key}" is never cited.`));
    }
  }
  return analysis;
}
