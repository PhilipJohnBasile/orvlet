---
description: Hand a web task to the browser subagent and report its findings
argument-hint: <what to do in the browser>
---
The user ran /browser. Hand this task to the `browser` subagent with the `Agent` tool
(`subagent_type: "browser"`), then report its answer to the user:

$ARGUMENTS

Pass the task in the subagent's prompt with every detail the user gave (URLs, what to look for,
what counts as done). Do not do the browser steps yourself. If the `browser` subagent is not
available (Browser Use is turned off), say so and stop.
