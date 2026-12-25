/**
 * Environment rendering of the LaTeX paper compile (specs/latex-paper-workspace.md, "Compile"):
 * math with LaTeX numbering, verbatim, tabular, floats, lists and the abstract. Pure.
 */
import type { BibEntry } from "./latex-paper-bibtex.js";
import { escapeXml } from "./latex-paper-math.js";
import { readArguments, type PaperDiagnostic } from "./latex-paper-project.js";
import { FLOAT_ENVIRONMENTS, LIST_ENVIRONMENTS, MATH_ENVIRONMENTS, MULTI_ROW_ENVIRONMENTS, splitMathRows, VERBATIM } from "./latex-paper-render-parts.js";

export interface RenderState {
  pass: 1 | 2;
  sections: number[];
  figure: number;
  table: number;
  equation: number;
  target: { number: string; kind: string } | undefined;
  labelNumbers: Map<string, { number: string; kind: string }>;
  citationOrder: string[];
  entries: Map<string, BibEntry>;
  floatStack: { kind: "figure" | "table"; number?: string }[];
  listStack: { tag: string; itemOpen: boolean }[];
  out: string[];
  paragraph: string;
  diagnostics: PaperDiagnostic[];
  rendering: string[];
  meta: { title?: string; author?: string; date?: string };
  bibliographyRendered: boolean;
}


export function flush(state: RenderState): void {
  const text = state.paragraph.trim();
  if (text) state.out.push(state.listStack.length > 0 ? text : `<p>${text}</p>`);
  state.paragraph = "";
}

export function emitBlock(state: RenderState, html: string): void {
  flush(state);
  state.out.push(html);
}

export interface SegmentContext {
  state: RenderState;
  /** Masked text being rendered and its offset in the original file. */
  text: string;
  base: number;
  original: string;
  inlineHtml: (fragment: string, offset: number) => string;
  math: (body: string, offset: number, display: boolean) => string;
}

/** Renders `\\begin{environment}` whose arguments end at `start`; returns the next index. */
export function renderBeginEnvironment(context: SegmentContext, environment: string, start: number): number {
  const { state, text, base, original, inlineHtml, math } = context;
  let index = start;
    if (MATH_ENVIRONMENTS.has(environment)) {
      const close = `\\end{${environment}}`;
      const end = text.indexOf(close, index);
      const bodyEnd = end < 0 ? text.length : end;
      const body = text.slice(index, bodyEnd);
      const starred = environment.endsWith("*") || environment === "displaymath" || environment === "math";
      const anchors = [...body.matchAll(/\\label\s*\{([^}]*)\}/gu)].map((label) => `<a id="label-${escapeXml((label[1] ?? "").trim())}"></a>`).join("");
      const assign = (fragment: string): string => {
        if (starred || /\\(?:nonumber|notag)\b/u.test(fragment)) return "";
        state.equation += 1;
        const number = String(state.equation);
        state.target = { number, kind: "equation" };
        for (const label of fragment.matchAll(/\\label\s*\{([^}]*)\}/gu)) {
          if (state.pass === 1) state.labelNumbers.set((label[1] ?? "").trim(), { number, kind: "equation" });
        }
        return number;
      };
      if (MULTI_ROW_ENVIRONMENTS.has(environment.replace(/\*$/u, ""))) {
        // One number per row, as LaTeX numbers align/gather/eqnarray rows.
        const rows = splitMathRows(body).map((row) => {
          const number = assign(row);
          return number ? `${row} & \\text{(${number})}` : row;
        });
        emitBlock(state, `<div class="equation">${anchors}${math(rows.join(" \\\\ "), index, true)}</div>`);
      } else {
        const number = assign(body);
        emitBlock(state, `<div class="equation">${anchors}${math(body, index, true)}${number ? `<span class="equation-number">(${number})</span>` : ""}</div>`);
      }
      index = bodyEnd + close.length;
      return index;
    }
    if (VERBATIM.has(environment)) {
      const close = `\\end{${environment}}`;
      const end = text.indexOf(close, index);
      const bodyEnd = end < 0 ? text.length : end;
      emitBlock(state, `<pre>${escapeXml(original.slice(base + index, base + bodyEnd).replace(/^\n/u, ""))}</pre>`);
      index = bodyEnd + close.length;
      return index;
    }
    if (environment === "tabular" || environment === "tabular*" || environment === "tabularx") {
      let cursor = index;
      if (environment !== "tabular") cursor = readArguments(text, cursor, 0).next;
      cursor = readArguments(text, cursor, 1).next;
      const close = `\\end{${environment}}`;
      const end = text.indexOf(close, cursor);
      const bodyEnd = end < 0 ? text.length : end;
      const body = text.slice(cursor, bodyEnd);
      const rows: string[] = [];
      let rowOffset = cursor;
      for (const rowText of body.split(/\\\\/u)) {
        const cleaned = rowText.replace(/\\(?:hline|toprule|midrule|bottomrule)\b/gu, "");
        if (cleaned.trim()) {
          let cellOffset = rowOffset;
          const cells = cleaned.split(/(?<!\\)&/u).map((cell) => {
            const html = inlineHtml(cell, base + cellOffset);
            cellOffset += cell.length + 1;
            return `<td>${html}</td>`;
          });
          rows.push(`<tr>${cells.join("")}</tr>`);
        }
        rowOffset += rowText.length + 2;
      }
      emitBlock(state, `<table class="tabular">${rows.join("")}</table>`);
      index = bodyEnd + close.length;
      return index;
    }
    if (FLOAT_ENVIRONMENTS.has(environment)) {
      const optional = /^\s*\[[^\]]*\]/u.exec(text.slice(index));
      if (optional) index += optional[0].length;
      flush(state);
      const kind = environment.startsWith("figure") ? "figure" : "table";
      state.floatStack.push({ kind });
      state.out.push(`<figure class="${kind}">`);
      return index;
    }
    if (LIST_ENVIRONMENTS[environment]) {
      flush(state);
      const tag = LIST_ENVIRONMENTS[environment] as string;
      state.listStack.push({ tag, itemOpen: false });
      state.out.push(`<${tag}>`);
      return index;
    }
    if (environment === "abstract") {
      emitBlock(state, `<section class="abstract"><h2>Abstract</h2>`);
      return index;
    }
    if (environment === "thebibliography") {
      index = readArguments(text, index, 0).next;
      return index;
    }
  flush(state);
  return index;
}

/** Renders `\\end{environment}`. */
export function renderEndEnvironment(context: SegmentContext, environment: string): void {
  const { state } = context;
    if (FLOAT_ENVIRONMENTS.has(environment)) {
      flush(state);
      state.floatStack.pop();
      state.out.push("</figure>");
      return;
    }
    if (LIST_ENVIRONMENTS[environment]) {
      flush(state);
      const list = state.listStack.pop();
      if (list?.itemOpen) state.out.push(list.tag === "dl" ? "</dd>" : "</li>");
      state.out.push(`</${list?.tag ?? "ul"}>`);
      return;
    }
    if (environment === "abstract") {
      emitBlock(state, "</section>");
      return;
    }
  flush(state);
}
