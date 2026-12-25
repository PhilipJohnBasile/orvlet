---
name: pdf
description: "Use to create a PDF document with the CreateDocument tool from Markdown content (headings, paragraphs, lists, tables, code, page breaks). Works offline without any PDF library; the user can preview it in Orvlet."
when_to_use: "The user asks for a PDF, a printable document or a file to send as PDF."
---

# PDF documents

Use `CreateDocument` with a `.pdf` path and Markdown `content`:

```json
{
  "file_path": "out/handbook.pdf",
  "title": "Team handbook",
  "content": "# Welcome\n\nThis handbook covers...\n\n## Tools\n\n- Editor\n- Terminal\n\n---\n\n# Appendix\n\n| Term | Meaning |\n| --- | --- |\n| PR | Pull request |"
}
```

- Pages are US Letter with 1-inch margins and page numbers. Fonts are the standard Helvetica and
  Courier, which cover Western European text. Characters outside that set (for example Chinese,
  Arabic or emoji) are written as `?` and the tool result says how many; for such text create a
  `.docx` instead and tell the user.
- `---` starts a new page. Tables split columns evenly; keep them to a few short columns.
- An existing file is refused unless `"overwrite": true` (only with consent).
- For typeset math or a publication layout, use the `latex` skill instead.
- To read an existing PDF, use `Read` (it extracts the text and can render pages).
