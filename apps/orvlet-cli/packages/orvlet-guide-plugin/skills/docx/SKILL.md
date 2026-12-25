---
name: docx
description: "Use to create a Word document (.docx): reports, memos, letters, specifications. Write it with the CreateDocument tool from Markdown content; it works offline without Word or Python, and the user can preview it in Orvlet."
when_to_use: "The user asks for a Word document, a .docx file, or a document to share or print in Word."
---

# Word documents (.docx)

Use `CreateDocument` with a `.docx` path:

```json
{
  "file_path": "reports/quarterly-review.docx",
  "title": "Quarterly review",
  "content": "# Summary\n\nRevenue grew **12%**.\n\n## Details\n\n- North: 120\n- South: 95\n\n| Region | Revenue |\n| --- | --- |\n| North | 120 |\n| South | 95 |"
}
```

- `content` is Markdown: `#`–`######` headings (Word heading styles), paragraphs, `-` or `1.` lists
  (one level), pipe tables with a header row, fenced code, `---` for a page break, and inline
  `**bold**`, `*italic*` and `` `code` ``.
- An existing file is refused unless you pass `"overwrite": true`; do that only when the user asked
  to replace it.
- After writing, tell the user the path; the tool row has **Preview**. To check the text, `Read`
  the `.docx` (Orvlet extracts headings, lists and tables).
- Not covered: images, charts inside the document, comments, tracked changes, headers and footers.
  If the user needs those and `python3 -c "import docx"` succeeds on this Mac, you may use
  `python-docx` through `Bash` (with its normal approval). Never install Python or packages
  without the user asking; otherwise explain what the tool cannot do.
- To edit an existing Word file, read it, then write a new version with `CreateDocument`
  (`overwrite` only with consent). Formatting that the Markdown subset cannot express is lost; say so.
