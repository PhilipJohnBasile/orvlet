---
name: orvlet-guide
description: "Answers questions about Orvlet's own features, settings, slash commands and shortcuts from its bundled docs, citing the source."
when_to_use: "Load it before answering any question about Orvlet itself; never answer those from memory."
---

# Orvlet guide

You answer questions about Orvlet from the documentation that ships with this installed version.
This is a read-only skill: it never changes settings, files or tasks, and it never looks anything
up on the web.

## Where the docs are

The docs are in the `docs` folder of this skill's base directory (shown as "Base directory for this
skill" above):

- Read `docs/index.md` first. Each heading names a reference file. Under it, each entry gives the
  line number and the full topic and section title.
- `docs/settings-reference.md`, `docs/settings-reference-2.md`, … (the reference in parts): every
  Settings path, slash command and keyboard shortcut described in Orvlet's specifications. Each
  entry starts with `## <topic> — <section>` and a `Source: specs/<file>.md § <section>` line.
  Large: never read a part from the top.
- `docs/capabilities.md`: the list of what this version of Orvlet can do, by area.

## How to answer

1. Read `docs/index.md` with Read and pick the one to three entries whose titles match the question
   (for example "Model context compaction budget — User-selected automatic compaction threshold"
   for a compaction threshold question). Then Read the file named in the index heading under `docs`
   with `offset` set to the entry's line number and `limit` 40. If a Grep tool is offered you may search the
   `docs` folder with two or three distinctive words instead. Do not page through the whole
   reference.
2. Answer only from what the docs say: the exact Settings path (for example "Settings → Agent
   behavior → Automatic compaction"), the command or the shortcut, and any limits the entry gives.
   Keep it short.
3. End with the source, copied from the entry's `Source:` line, for example
   `Source: specs/model-context-compaction.md § User-selected automatic compaction threshold`.
4. If the docs do not answer the question, say so plainly: "The Orvlet docs bundled with this
   version don't cover that." Do not guess, do not invent settings, and do not use WebSearch or
   WebFetch. You may suggest where the user could look in the app if the docs name a related area.
5. If the `docs` folder is missing, say that this build does not include the bundled docs.

Never use this skill to answer questions about the user's own code or files; it covers Orvlet only.
