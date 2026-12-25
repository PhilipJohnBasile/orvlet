/**
 * Structural compile of a multi-file LaTeX paper to one HTML document
 * (specs/latex-paper-workspace.md, "Compile"). Not TeX typesetting. Pure: the caller writes the files.
 */
import { lineColumnAt } from "./latex-paper-bibtex.js";
import { latexToMathml, escapeXml } from "./latex-paper-math.js";
import {
  analyzePaper,
  makeDiagnostic,
  readArguments,
  resolveInputPath,
  type PaperAnalysis,
  type PaperSources,
} from "./latex-paper-project.js";
import {
  bibliographyHtml,
  citationHtml,
  reviewHtml,
  SECTION_LEVELS,
  STYLE,
  SWALLOW_COMMANDS,
  SYMBOLS,
  WRAPPERS,
  type PaperCompileOptions,
  type PaperCompileResult,
} from "./latex-paper-render-parts.js";
import { emitBlock, flush, renderBeginEnvironment, renderEndEnvironment, type RenderState, type SegmentContext } from "./latex-paper-render-environments.js";

export type { PaperCompileOptions, PaperCompileResult, PaperCompileStats, RenderedReviewComment } from "./latex-paper-render-parts.js";

/** Renders `text` (masked LaTeX of `file`, or a fragment of it starting at `base`). */
function renderSegment(
  sources: PaperSources,
  analysis: PaperAnalysis,
  options: PaperCompileOptions,
  state: RenderState,
  file: string,
  text: string,
  base: number,
  inline: boolean,
): string {
  const original = sources.files.get(file) ?? "";
  const saveParagraph = inline ? state.paragraph : undefined;
  if (inline) state.paragraph = "";
  const inlineHtml = (fragment: string, offset: number) => renderSegment(sources, analysis, options, state, file, fragment, offset, true);
  const at = (offset: number) => lineColumnAt(original, base + offset);
  const math = (body: string, offset: number, display: boolean) => {
    const converted = latexToMathml(body.replace(/\\label\s*\{[^}]*\}/gu, ""), { display });
    if (state.pass === 1 && converted.unknownCommands.length > 0) {
      state.diagnostics.push(
        makeDiagnostic("unknown-math-command", file, at(offset), `Equation conversion does not know ${converted.unknownCommands.map((name) => `\\${name}`).join(", ")}; it is shown as an error box.`),
      );
    }
    return converted.mathml;
  };
  const context: SegmentContext = { state, text, base, original, inlineHtml, math };
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === "\\") {
      const word = /^\\([A-Za-z]+)(\*?)/u.exec(text.slice(index, index + 64));
      if (!word) {
        const next = text[index + 1] ?? "";
        index += 2;
        if (next === "\\") {
          state.paragraph += "<br>";
          continue;
        }
        if (next === "(" || next === "[") {
          const close = next === "(" ? "\\)" : "\\]";
          const end = text.indexOf(close, index);
          const bodyEnd = end < 0 ? text.length : end;
          const html = math(text.slice(index, bodyEnd), index, next === "[");
          if (next === "[") emitBlock(state, `<div class="equation">${html}</div>`);
          else state.paragraph += html;
          index = bodyEnd + 2;
          continue;
        }
        state.paragraph += SYMBOLS[next] ?? escapeXml(next);
        continue;
      }
      const name = word[1] as string;
      const starred = word[2] === "*";
      const after = index + word[0].length;
      const args = (optionalLimit: number) => readArguments(text, after, optionalLimit);
      if (name === "begin" || name === "end") {
        const parsed = args(0);
        const environment = parsed.required?.value.trim() ?? "";
        index = parsed.next;
        if (name === "begin") index = renderBeginEnvironment(context, environment, index);
        else renderEndEnvironment(context, environment);
        continue;
      }
      if (SECTION_LEVELS[name]) {
        const parsed = args(1);
        index = parsed.next;
        const level = SECTION_LEVELS[name] as number;
        let number = "";
        if (!starred) {
          state.sections = state.sections.slice(0, level);
          while (state.sections.length < level) state.sections.push(0);
          state.sections[level - 1] = (state.sections[level - 1] ?? 0) + 1;
          number = state.sections.join(".");
          state.target = { number, kind: "section" };
        }
        const title = parsed.required ? inlineHtml(parsed.required.value, base + parsed.required.start) : "";
        emitBlock(state, `<h${level + 1}${number ? ` id="sec-${number}"` : ""}>${number ? `<span class="section-number">${number}</span> ` : ""}${title}</h${level + 1}>`);
        continue;
      }
      if (name === "input" || name === "include" || name === "subfile") {
        const parsed = args(0);
        index = parsed.next;
        const resolved = parsed.required ? resolveInputPath(analysis.rootDir, parsed.required.value, sources.paths) : undefined;
        if (resolved && !state.rendering.includes(resolved) && analysis.masked.has(resolved)) {
          if (name === "include") flush(state);
          state.rendering.push(resolved);
          renderSegment(sources, analysis, options, state, resolved, analysis.masked.get(resolved) as string, 0, false);
          state.rendering.pop();
        } else {
          state.paragraph += `<span class="unresolved">[missing input: ${escapeXml(parsed.required?.value.trim() ?? "")}]</span>`;
        }
        continue;
      }
      if (name === "label") {
        const parsed = args(0);
        index = parsed.next;
        const key = parsed.required?.value.trim() ?? "";
        if (state.pass === 1 && state.target && !state.labelNumbers.has(key)) state.labelNumbers.set(key, state.target);
        state.paragraph += `<a id="label-${escapeXml(key)}"></a>`;
        continue;
      }
      if (/^(?:ref|eqref|autoref|cref|Cref|pageref|nameref)$/u.test(name)) {
        const parsed = args(0);
        index = parsed.next;
        const keys = (parsed.required?.value ?? "").split(",").map((key) => key.trim()).filter(Boolean);
        const rendered = keys.map((key) => {
          const target = state.labelNumbers.get(key);
          if (!target) return '<span class="unresolved">??</span>';
          const kindName = target.kind === "equation" ? "Equation" : target.kind === "figure" ? "Figure" : target.kind === "table" ? "Table" : "Section";
          const shown = name === "eqref" || (target.kind === "equation" && /ref$/iu.test(name) && name !== "ref" && name !== "pageref") ? `(${target.number})` : target.number;
          const prefix = name === "autoref" || name === "cref" || name === "Cref" ? `${kindName} ` : "";
          return `<a class="ref" href="#label-${escapeXml(key)}">${prefix}${escapeXml(shown)}</a>`;
        });
        state.paragraph += rendered.join(", ");
        continue;
      }
      if (/^(?:cite|citep|citet|citealp|citeauthor|citeyear|parencite|textcite|autocite|footcite|nocite)$/u.test(name)) {
        const parsed = args(2);
        index = parsed.next;
        const keys = (parsed.required?.value ?? "").split(",").map((key) => key.trim()).filter((key) => key && key !== "*");
        if (state.pass === 1) for (const key of keys) if (state.entries.has(key) && !state.citationOrder.includes(key)) state.citationOrder.push(key);
        if (name === "nocite") continue;
        state.paragraph += citationHtml(name, keys, parsed.optional, state.entries, state.citationOrder);
        continue;
      }
      if (name === "includegraphics") {
        const parsed = args(1);
        index = parsed.next;
        const figure = analysis.figures.find((item) => item.file === file && item.start >= base + (parsed.required?.start ?? 0) && item.end <= base + (parsed.required?.end ?? 0));
        const written = parsed.required?.value.trim() ?? "";
        state.paragraph += figure?.resolved
          ? `<img src="${escapeXml(options.assetHref(figure.resolved))}" alt="${escapeXml(written)}">`
          : `<span class="unresolved">[missing figure: ${escapeXml(written)}]</span>`;
        continue;
      }
      if (name === "caption") {
        const parsed = args(1);
        index = parsed.next;
        const float = state.floatStack[state.floatStack.length - 1];
        const kind = float?.kind ?? "figure";
        if (kind === "figure") state.figure += 1;
        else state.table += 1;
        const number = String(kind === "figure" ? state.figure : state.table);
        if (float) float.number = number;
        state.target = { number, kind };
        const caption = parsed.required ? inlineHtml(parsed.required.value, base + parsed.required.start) : "";
        emitBlock(state, `<figcaption><span class="caption-label">${kind === "figure" ? "Figure" : "Table"} ${number}:</span> ${caption}</figcaption>`);
        continue;
      }
      if (name === "item") {
        const optional = /^\s*\[([^\]]*)\]/u.exec(text.slice(after));
        index = after + (optional ? optional[0].length : 0);
        flush(state);
        const list = state.listStack[state.listStack.length - 1];
        if (list) {
          if (list.itemOpen) state.out.push(list.tag === "dl" ? "</dd>" : "</li>");
          if (list.tag === "dl") state.out.push(`<dt>${optional ? inlineHtml(optional[1] ?? "", base + after) : ""}</dt><dd>`);
          else state.out.push("<li>");
          list.itemOpen = true;
        }
        continue;
      }
      if (name === "maketitle") {
        index = after;
        emitBlock(
          state,
          `<header class="title-block">${state.meta.title ? `<h1>${state.meta.title}</h1>` : ""}${state.meta.author ? `<p class="authors">${state.meta.author}</p>` : ""}${state.meta.date ? `<p class="date">${state.meta.date}</p>` : ""}</header>`,
        );
        continue;
      }
      if (name === "bibliography" || name === "printbibliography") {
        index = name === "bibliography" ? args(0).next : readArguments(text, after, 1).next;
        if (state.pass === 2) emitBlock(state, bibliographyHtml(state.entries, state.citationOrder, analysis.nociteAll));
        state.bibliographyRendered = true;
        continue;
      }
      if (name === "url" || name === "href") {
        const first = args(0);
        const second = name === "href" ? readArguments(text, first.next, 0) : undefined;
        index = (second ?? first).next;
        const url = first.required?.value.trim() ?? "";
        const label = second?.required ? inlineHtml(second.required.value, base + second.required.start) : escapeXml(url);
        state.paragraph += /^https?:\/\//u.test(url) ? `<a href="${escapeXml(url)}" rel="noreferrer">${label}</a>` : label;
        continue;
      }
      if (WRAPPERS[name]) {
        const parsed = args(0);
        index = parsed.next;
        const [open, close] = WRAPPERS[name] as [string, string];
        state.paragraph += `${open}${parsed.required ? inlineHtml(parsed.required.value, base + parsed.required.start) : ""}${close}`;
        continue;
      }
      if (SWALLOW_COMMANDS[name] !== undefined) {
        let cursor = after;
        for (let count = 0; count < (SWALLOW_COMMANDS[name] as number); count += 1) cursor = readArguments(text, cursor, 1).next;
        index = cursor;
        continue;
      }
      if (SYMBOLS[name] !== undefined) {
        index = after;
        state.paragraph += SYMBOLS[name];
        continue;
      }
      // Unknown command: keep its first argument's text.
      const parsed = args(0);
      index = parsed.next;
      if (parsed.required) state.paragraph += inlineHtml(parsed.required.value, base + parsed.required.start);
      continue;
    }
    if (char === "$") {
      const display = text[index + 1] === "$";
      const open = display ? 2 : 1;
      let end = index + open;
      while (end < text.length && !(text[end] === "$" && text[end - 1] !== "\\")) end += 1;
      const html = math(text.slice(index + open, end), index + open, display);
      if (display) emitBlock(state, `<div class="equation">${html}</div>`);
      else state.paragraph += html;
      index = end + open;
      continue;
    }
    if (char === "\n" && !inline) {
      const blankLine = /^\n[ \t]*\n\s*/u.exec(text.slice(index));
      if (blankLine) {
        flush(state);
        index += blankLine[0].length;
        continue;
      }
    }
    if (char === "{" || char === "}") {
      index += 1;
      continue;
    }
    if (char === "~") {
      state.paragraph += " ";
      index += 1;
      continue;
    }
    if (text.startsWith("---", index)) {
      state.paragraph += "—";
      index += 3;
      continue;
    }
    if (text.startsWith("--", index)) {
      state.paragraph += "–";
      index += 2;
      continue;
    }
    if (text.startsWith("``", index) || text.startsWith("''", index)) {
      state.paragraph += text[index] === "`" ? "“" : "”";
      index += 2;
      continue;
    }
    state.paragraph += escapeXml(char === "\n" ? " " : char);
    index += 1;
  }
  if (inline) {
    const html = state.paragraph.replace(/\s+/gu, " ").trim();
    state.paragraph = saveParagraph ?? "";
    return html;
  }
  return "";
}


/** Analyzes and renders the paper (two passes: numbering, then output). */
export function compilePaper(sources: PaperSources, options: PaperCompileOptions): PaperCompileResult {
  const analysis = analyzePaper(sources);
  const rootMasked = analysis.masked.get(sources.root) ?? "";
  const beginDocument = rootMasked.indexOf("\\begin{document}");
  const endDocument = rootMasked.lastIndexOf("\\end{document}");
  const bodyStart = beginDocument < 0 ? 0 : beginDocument + "\\begin{document}".length;
  const bodyEnd = endDocument < 0 || endDocument < bodyStart ? rootMasked.length : endDocument;
  const preamble = beginDocument < 0 ? "" : rootMasked.slice(0, beginDocument);
  const entries = new Map(analysis.entries.map((entry) => [entry.key, entry]));

  const newState = (pass: 1 | 2, previous?: RenderState): RenderState => ({
    pass,
    sections: [],
    figure: 0,
    table: 0,
    equation: 0,
    target: undefined,
    labelNumbers: previous?.labelNumbers ?? new Map(),
    citationOrder: previous?.citationOrder ?? [],
    entries,
    floatStack: [],
    listStack: [],
    out: [],
    paragraph: "",
    diagnostics: previous?.diagnostics ?? [],
    rendering: [sources.root],
    meta: {},
    bibliographyRendered: false,
  });

  const run = (state: RenderState) => {
    for (const field of ["title", "author", "date"] as const) {
      const match = new RegExp(`\\\\${field}\\s*(?=[\\[{])`, "u").exec(preamble);
      if (!match) continue;
      const parsed = readArguments(preamble, match.index + match[0].length, 1);
      if (parsed.required) {
        state.meta[field] = renderSegment(sources, analysis, options, state, sources.root, parsed.required.value.replace(/\s*\\and\b\s*/gu, ", ").replace(/\\\\/gu, " "), parsed.required.start, true);
      }
    }
    renderSegment(sources, analysis, options, state, sources.root, rootMasked.slice(bodyStart, bodyEnd), bodyStart, false);
    flush(state);
  };
  const first = newState(1);
  run(first);
  const second = newState(2, first);
  run(second);
  if (!second.bibliographyRendered && (second.citationOrder.length > 0 || analysis.nociteAll)) second.out.push(bibliographyHtml(second.entries, second.citationOrder, analysis.nociteAll));

  const title = second.meta.title ? second.meta.title.replace(/<[^>]+>/gu, "") : sources.root;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="orvlet paper build">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
${second.out.join("\n")}
${reviewHtml(options.comments ?? [])}
</body>
</html>
`;
  const diagnostics = [...analysis.diagnostics, ...first.diagnostics];
  const severityRank = { error: 0, warning: 1, info: 2 } as const;
  diagnostics.sort((left, right) => severityRank[left.severity] - severityRank[right.severity] || (left.file < right.file ? -1 : left.file > right.file ? 1 : left.line - right.line || left.column - right.column));
  const citedEntries = second.citationOrder.length + (analysis.nociteAll ? analysis.entries.filter((entry) => !second.citationOrder.includes(entry.key)).length : 0);
  return {
    analysis,
    diagnostics,
    html,
    stats: {
      files: analysis.texFiles.length + analysis.bibFiles.length,
      labels: analysis.labels.length,
      references: analysis.references.length,
      citations: analysis.citations.length,
      bibEntries: analysis.entries.length,
      citedEntries,
      figures: second.figure,
      tables: second.table,
      equations: second.equation,
    },
    labelNumbers: second.labelNumbers,
    citationOrder: second.citationOrder,
  };
}
