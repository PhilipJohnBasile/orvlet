---
description: Run a project goal as its orchestrator on the team board, resuming work already on the board
argument-hint: <goal, or "continue">
skills: orchestrate
---
Use the `orchestrate` skill to act as this project's orchestrator for:

$ARGUMENTS

Start by reading the team board (`TeamBoard list`): the board is the durable state of the project's
team, so earlier orchestration runs may already have cards, workers and hand-offs on it. Continue
that work instead of planning it again. Use `TeamBoard`, `TeamDispatch`, `TeamChannel`,
`ListAgents`, `SendMessage` and `TaskStop` as the skill describes. When nothing is left to do, or
you are waiting on the user, report the board's state: what is done, what is in progress and by
whom, and what is blocked.
