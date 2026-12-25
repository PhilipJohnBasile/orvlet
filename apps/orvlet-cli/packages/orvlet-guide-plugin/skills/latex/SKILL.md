---
name: latex
description: "Use to produce a LaTeX document (.tex) with the CreateDocument tool, and compile it to PDF only when a TeX engine is already installed on this Mac. Without TeX, also produce a .pdf with CreateDocument."
when_to_use: "The user asks for LaTeX, a .tex file, a paper or typeset math."
---

# LaTeX documents

1. Write the source with `CreateDocument` and a `.tex` path. `content` is the same Markdown subset
   as for Word and PDF; the tool escapes special characters and writes a complete `article`
   (`\section*`, `itemize`/`enumerate`, `booktabs` tables, `listings` for code, `\newpage` for
   `---`).
2. For math or commands the Markdown subset cannot express, write or `Edit` the `.tex` directly
   after creating it (for example `\begin{equation} … \end{equation}`).
3. Compiling is optional and never automatic:
   - Check for an engine with `command -v tectonic latexmk pdflatex xelatex` through `Bash`.
   - If one exists, compile in the file's folder with its normal approval, for example
     `latexmk -pdf -interaction=nonstopmode paper.tex` or `tectonic paper.tex`. Tectonic may
     download packages on first use; ask the user before running it if the network is involved.
   - If none exists, do not install one. Also create `paper.pdf` with `CreateDocument` from the same
     Markdown so the user has a PDF, and say the `.tex` can be compiled later.
4. Tell the user the paths. The `.tex` file opens as source in Orvlet; a compiled or generated
   `.pdf` has a preview.
