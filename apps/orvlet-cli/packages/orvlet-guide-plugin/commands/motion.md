---
description: Turn selected content into an editable animated explainer with MP4 export
argument-hint: <selected text, numbers or notes>
---
Make an editable animated explainer of this content with the `CreateMotion` tool:

$ARGUMENTS

How to build it:

1. Use only the words and numbers in the content above. Do not invent figures, names or claims; if
   the content has no numbers, make text-only scenes.
2. Plan 2 to 6 scenes, one idea each. Give each scene a short `heading`, at most one sentence of
   `text`, and a `chart` (bar for categories, line for a series over time) only where the content
   has values to compare. Use `durationMs` between 2000 and 5000.
3. Call `CreateMotion` once with a `title` and the `scenes`. If it is refused, fix what the message
   names and call it again.
4. Reply with the scene list from the result and tell the user to open `/design` → Animations to
   preview it, revise it (or ask you to, with `EditMotion`) and export MP4.
