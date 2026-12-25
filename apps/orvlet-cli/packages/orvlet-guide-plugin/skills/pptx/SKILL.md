---
name: pptx
description: "Use to create a PowerPoint presentation (.pptx) with the CreateDocument tool: 16:9 slides with a title, bullets, body text, a simple table and speaker notes. Works offline; the user can preview it in Orvlet."
when_to_use: "The user asks for slides, a deck, a presentation or a .pptx file."
---

# PowerPoint presentations (.pptx)

Use `CreateDocument` with a `.pptx` path and `slides`:

```json
{
  "file_path": "decks/launch-plan.pptx",
  "title": "Launch plan",
  "slides": [
    { "title": "Launch plan", "body": "Q3 2026", "notes": "Welcome everyone." },
    { "title": "Goals", "bullets": ["Ship the beta", "**200** pilot users", "Weekly releases"] },
    { "title": "Budget", "table": { "header": ["Item", "Cost"], "rows": [["Design", "$10k"], ["Ads", "$5k"]] } }
  ]
}
```

- One idea per slide; 3–6 bullets of a few words each. Put detail in `notes` (speaker notes),
  not on the slide.
- `bullets` and `body` accept inline `**bold**`, `*italic*` and `` `code` ``. A table has at most
  12 columns and 20 rows; split larger tables across slides.
- Up to 200 slides. An existing file is refused unless `"overwrite": true` (only with consent).
- After writing, give the path; the tool row has **Preview**. `Read` of the `.pptx` returns the
  slide text and notes in order, which is how to check the result.
- Not covered: images, charts, themes and animations. If the user needs them and
  `python3 -c "import pptx"` succeeds, you may use `python-pptx` through `Bash` (normal approval);
  never install anything without being asked.
