---
name: skill-creator
description: "Create or revise a project or personal Orvlet skill when the user wants to save a repeatable workflow in a SKILL.md file."
---

# Create an Orvlet skill

Identify a request that should trigger the skill, the inputs it can expect and the result a user
can check. Use the user's example when available. Ask one focused question if a missing detail
would change the destination or the workflow.

1. Use the scope selected by the user. Default to the active project at
   `.orvlet/skills/<name>/SKILL.md`. For a personal skill available across projects, use
   `~/.orvlet/skills/<name>/SKILL.md` on the host where the task runs. Choose a name of 1–64
   lowercase letters or digits, with single hyphens between words.
2. Inspect the destination and check for an existing skill with that name. When revising a skill,
   confirm its path and read its instructions and linked resources. Preserve user edits, frontmatter
   and supporting files unrelated to the request. If the name belongs to a bundled skill or to
   another scope, explain the collision and agree on a destination before writing.
3. Write the file using the task's normal file tools and approvals. Set the frontmatter `name` to
   the directory name. Give it a single-line `description` (1–1,024 characters) explaining when
   to use it. In the body, tell the next agent what to read, what to produce and how to recognize
   success. Use paths relative to the skill directory for supporting files. Keep private examples
   and credentials out of reusable instructions.

For example, a project that routinely asks for release summaries could start with this file.

```markdown
---
name: release-summary
description: "Turn selected release notes into a summary of shipped changes, fixes and outstanding work."
---
Read the supplied notes. Group shipped items under Changes and Fixes. List unresolved items under
Follow-ups, preserving any named owner. Omit empty sections. Trace each item to a supplied note.
```

From the selected workspace, run `orvlet skills list` and `orvlet skills inspect <name>` when the
CLI is available. Check the displayed path and instructions against the file you wrote. In the
workbench, the user can find the skill in Settings → Skills and mention it with
`$` in a task. Try the skill on one representative request and report the file path, the result
and any check that still needs the user's environment.
