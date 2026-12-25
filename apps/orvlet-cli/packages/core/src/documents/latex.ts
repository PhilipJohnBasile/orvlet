// LaTeX (.tex) writer (specs/document-skills.md): a complete `article` document. The tool never runs
// TeX; the `latex` skill compiles only when a local engine exists.
import type { DocumentBlock, InlineRun } from "./markdown.js";

const SPECIALS: Readonly<Record<string, string>> = {
  "\\": "\\textbackslash{}",
  "&": "\\&",
  "%": "\\%",
  $: "\\$",
  "#": "\\#",
  _: "\\_",
  "{": "\\{",
  "}": "\\}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
  "<": "\\textless{}",
  ">": "\\textgreater{}",
};

export function escapeLatex(text: string): string {
  return text.replace(/[\\&%$#_{}~^<>]/g, (character) => SPECIALS[character] ?? character);
}

function inline(runs: readonly InlineRun[]): string {
  return runs
    .map((run) => {
      const text = escapeLatex(run.text);
      if (run.code) return `\\texttt{${text}}`;
      if (run.bold && run.italic) return `\\textbf{\\emph{${text}}}`;
      if (run.bold) return `\\textbf{${text}}`;
      if (run.italic) return `\\emph{${text}}`;
      return text;
    })
    .join("");
}

const SECTION = ["", "section", "subsection", "subsubsection", "paragraph", "subparagraph", "subparagraph"];

export function createLatex(blocks: readonly DocumentBlock[], options: { title?: string }): string {
  const lines: string[] = [
    "\\documentclass[11pt]{article}",
    "\\usepackage[utf8]{inputenc}",
    "\\usepackage[T1]{fontenc}",
    "\\usepackage[margin=1in]{geometry}",
    "\\usepackage{booktabs}",
    "\\usepackage{listings}",
    "\\usepackage{hyperref}",
    "\\lstset{basicstyle=\\ttfamily\\small,breaklines=true,columns=fullflexible}",
  ];
  if (options.title) lines.push(`\\title{${escapeLatex(options.title)}}`, "\\date{}");
  lines.push("", "\\begin{document}");
  if (options.title) lines.push("\\maketitle");
  for (const block of blocks) {
    lines.push("");
    switch (block.type) {
      case "heading":
        lines.push(`\\${SECTION[block.level]}*{${inline(block.runs)}}`);
        break;
      case "paragraph":
        lines.push(inline(block.runs));
        break;
      case "list": {
        const environment = block.ordered ? "enumerate" : "itemize";
        lines.push(`\\begin{${environment}}`);
        for (const item of block.items) lines.push(`  \\item ${inline(item)}`);
        lines.push(`\\end{${environment}}`);
        break;
      }
      case "table": {
        const columns = Math.max(1, block.header.length);
        lines.push("\\begin{center}", `\\begin{tabular}{${"l".repeat(columns)}}`, "\\toprule");
        lines.push(`${block.header.map((cell) => `\\textbf{${inline(cell)}}`).join(" & ")} \\\\`, "\\midrule");
        for (const row of block.rows) lines.push(`${row.map((cell) => inline(cell)).join(" & ")} \\\\`);
        lines.push("\\bottomrule", "\\end{tabular}", "\\end{center}");
        break;
      }
      case "code":
        // A literal end marker inside the listing would close it early.
        lines.push("\\begin{lstlisting}", block.text.replace(/\\end\{lstlisting\}/g, "\\end {lstlisting}"), "\\end{lstlisting}");
        break;
      case "pageBreak":
        lines.push("\\newpage");
        break;
    }
  }
  lines.push("", "\\end{document}", "");
  return lines.join("\n");
}
