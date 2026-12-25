/**
 * Types, command tables and HTML fragments of the LaTeX paper compile
 * (specs/latex-paper-workspace.md, "Compile"). Pure.
 */
import { bibAuthorLastNames, plainBibText, type BibEntry } from "./latex-paper-bibtex.js";
import { escapeXml } from "./latex-paper-math.js";
import type { PaperAnalysis, PaperDiagnostic } from "./latex-paper-project.js";

export interface RenderedReviewComment {
  id: string;
  file: string;
  line: number;
  anchorState: "anchored" | "moved" | "orphaned";
  quote: string;
  author: string;
  body: string;
  status: "open" | "resolved";
  replies: { author: string; body: string }[];
}

export interface PaperCompileOptions {
  /** Maps a project-relative figure path to the `src` used in the HTML. */
  assetHref: (path: string) => string;
  comments?: readonly RenderedReviewComment[];
}

export interface PaperCompileStats {
  files: number;
  labels: number;
  references: number;
  citations: number;
  bibEntries: number;
  citedEntries: number;
  figures: number;
  tables: number;
  equations: number;
}

export interface PaperCompileResult {
  analysis: PaperAnalysis;
  diagnostics: PaperDiagnostic[];
  html: string;
  stats: PaperCompileStats;
  /** Label key to its printed number and kind. */
  labelNumbers: Map<string, { number: string; kind: string }>;
  /** Cited keys in first-citation order (numbering order). */
  citationOrder: string[];
}

export const SWALLOW_COMMANDS: Record<string, number> = {
  documentclass: 1, usepackage: 1, graphicspath: 1, bibliographystyle: 1, title: 1, author: 1, date: 1,
  newcommand: 2, renewcommand: 2, providecommand: 2, DeclareMathOperator: 2, setlength: 2, addtolength: 2,
  setcounter: 2, hypersetup: 1, pagestyle: 1, thispagestyle: 1, vspace: 1, hspace: 1, addbibresource: 1,
  centering: 0, noindent: 0, newpage: 0, clearpage: 0, tableofcontents: 0, hline: 0, toprule: 0,
  midrule: 0, bottomrule: 0, small: 0, footnotesize: 0, large: 0, Large: 0, normalsize: 0, protect: 0,
  appendix: 0, frontmatter: 0, mainmatter: 0, backmatter: 0, linewidth: 0, textwidth: 0, columnwidth: 0,
};
export const SYMBOLS: Record<string, string> = {
  ldots: "…", dots: "…", LaTeX: "LaTeX", TeX: "TeX", textendash: "–", textemdash: "—",
  S: "§", P: "¶", copyright: "©", textregistered: "®", dag: "†", ddag: "‡",
  quad: " ", qquad: "  ", today: "", "%": "%", "&": "&amp;", $: "$", "#": "#", _: "_", "{": "{",
  "}": "}", " ": " ", ",": " ", ";": " ", "@": "", "/": "",
};
export const WRAPPERS: Record<string, [string, string]> = {
  textbf: ["<strong>", "</strong>"], textit: ["<em>", "</em>"], emph: ["<em>", "</em>"], textsl: ["<em>", "</em>"],
  texttt: ["<code>", "</code>"], underline: ["<u>", "</u>"], textsc: ['<span class="smallcaps">', "</span>"],
  textrm: ["", ""], textsf: ["", ""], mbox: ["", ""], text: ["", ""], textup: ["", ""], paragraph: ["<strong>", "</strong> "],
  footnote: ['<span class="footnote">(', ")</span>"], thanks: ['<span class="footnote">(', ")</span>"],
};
export const MATH_ENVIRONMENTS = new Set(["equation", "equation*", "align", "align*", "gather", "gather*", "multline", "multline*", "eqnarray", "eqnarray*", "displaymath", "math"]);
export const FLOAT_ENVIRONMENTS = new Set(["figure", "figure*", "table", "table*"]);
export const LIST_ENVIRONMENTS: Record<string, string> = { itemize: "ul", enumerate: "ol", description: "dl" };
export const SECTION_LEVELS: Record<string, number> = { section: 1, subsection: 2, subsubsection: 3 };
export const MULTI_ROW_ENVIRONMENTS = new Set(["align", "gather", "eqnarray"]);

/** Splits a math body at top-level `\\` (not inside braces or nested environments). */
export function splitMathRows(body: string): string[] {
  const rows: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "\\") {
      if (body.startsWith("\\begin", index)) depth += 1;
      else if (body.startsWith("\\end", index)) depth -= 1;
      else if (body[index + 1] === "\\" && depth === 0) {
        rows.push(body.slice(start, index));
        start = index + 2;
      }
      index += 1;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
  }
  rows.push(body.slice(start));
  return rows.filter((row) => row.trim().length > 0);
}
export const VERBATIM = new Set(["verbatim", "Verbatim", "lstlisting", "minted"]);

export function bibliographyHtml(entries: ReadonlyMap<string, BibEntry>, citationOrder: readonly string[], nociteAll: boolean): string {
  const keys = [...citationOrder];
  if (nociteAll) for (const key of entries.keys()) if (!keys.includes(key)) keys.push(key);
  const items = keys
    .map((key, index) => {
      const entry = entries.get(key);
      if (!entry) return "";
      const fields = entry.fields;
      const authors = bibAuthorLastNames(fields.author).join(", ");
      const venue = plainBibText(fields.journal ?? fields.booktitle ?? fields.publisher ?? fields.howpublished ?? "");
      const volume = fields.volume ? `, ${escapeXml(fields.volume)}${fields.number ? `(${escapeXml(fields.number)})` : ""}` : "";
      const pages = fields.pages ? `:${escapeXml(fields.pages.replace(/--/gu, "–"))}` : "";
      const parts = [
        authors ? `${escapeXml(authors)}.` : "",
        fields.title ? ` <span class="bib-title">${escapeXml(plainBibText(fields.title))}</span>.` : "",
        venue ? ` <em>${escapeXml(venue)}</em>${volume}${pages}${fields.year ? "," : "."}` : "",
        fields.year ? ` ${escapeXml(fields.year)}.` : "",
      ].join("");
      return `<li id="bib-${escapeXml(key)}" value="${index + 1}"><span class="bib-key">[${index + 1}]</span> ${parts}</li>`;
    })
    .join("\n");
  return `<section class="references"><h2>References</h2><ol class="bibliography">\n${items}\n</ol></section>`;
}

/** Citation markup: numbers in first-citation order, `?` when unresolved (as LaTeX prints). */
export function citationHtml(name: string, keys: readonly string[], optional: readonly string[], entries: ReadonlyMap<string, BibEntry>, citationOrder: readonly string[]): string {
  const numbers = keys.map((key) => {
    const position = citationOrder.indexOf(key);
    return position < 0 ? '<span class="unresolved">?</span>' : `<a class="cite" href="#bib-${escapeXml(key)}">${position + 1}</a>`;
  });
  const noteText = optional[optional.length - 1]?.trim() ?? "";
  const note = noteText ? `, ${escapeXml(noteText).replace(/~/gu, "\u00a0")}` : "";
  const authorsOf = (key: string) => {
    const names = bibAuthorLastNames(entries.get(key)?.fields.author);
    return names.length === 0 ? escapeXml(key) : escapeXml(names.length > 2 ? `${names[0]} et al.` : names.join(" and "));
  };
  if (name === "citeauthor") return keys.map(authorsOf).join(", ");
  if (name === "citeyear") return keys.map((key) => escapeXml(entries.get(key)?.fields.year ?? "?")).join(", ");
  if (name === "citet" || name === "textcite") return keys.map((key, position) => `${authorsOf(key)} [${numbers[position]}]`).join(", ");
  return `[${numbers.join(", ")}${note}]`;
}

export const STYLE = `body{font-family:Georgia,"Times New Roman",serif;max-width:46rem;margin:2rem auto;padding:0 1rem;line-height:1.55;color:#1d1d1f;background:#fff}
h1{font-size:1.8rem;text-align:center;margin-bottom:.25rem}.authors,.date{text-align:center;margin:.2rem 0}
.abstract{margin:1.5rem 2rem;font-size:.95rem}.abstract h2{font-size:1rem;text-align:center}
figure{margin:1.5rem 0;text-align:center}figure img{max-width:100%}figcaption{font-size:.92rem;margin-top:.4rem}
.caption-label{font-weight:bold}.equation{display:flex;align-items:center;justify-content:center;gap:1rem;margin:1rem 0}
.equation-number{margin-left:auto}.unresolved{color:#b00020;font-weight:bold}.tabular{margin:0 auto;border-collapse:collapse}
.tabular td{padding:.2rem .6rem;border-bottom:1px solid #ccc}.references ol{padding-left:0;list-style:none}.bib-key{font-weight:bold}
.review{border-top:2px solid #888;margin-top:2rem}.review-comment{border-left:3px solid #c80;padding:.3rem .8rem;margin:.8rem 0}
.review-comment.orphaned{border-left-color:#b00020}.review-meta{font-size:.85rem;color:#555}.footnote{font-size:.85rem}
@media (prefers-color-scheme: dark){body{background:#151517;color:#e6e6e6}.review-meta{color:#aaa}.tabular td{border-bottom-color:#444}}`;

export function reviewHtml(comments: readonly RenderedReviewComment[]): string {
  if (comments.length === 0) return "";
  const items = comments.map((comment) => {
    const replies = comment.replies.map((reply) => `<li><strong>${escapeXml(reply.author)}</strong>: ${escapeXml(reply.body)}</li>`).join("");
    return `<div class="review-comment ${comment.anchorState}" id="comment-${escapeXml(comment.id)}"><div class="review-meta">${escapeXml(comment.file)}:${comment.line} · ${comment.anchorState} · ${comment.status}</div><blockquote>${escapeXml(comment.quote)}</blockquote><p><strong>${escapeXml(comment.author)}</strong>: ${escapeXml(comment.body)}</p>${replies ? `<ul>${replies}</ul>` : ""}</div>`;
  });
  return `<section class="review"><h2>Review comments</h2>\n${items.join("\n")}\n</section>`;
}
