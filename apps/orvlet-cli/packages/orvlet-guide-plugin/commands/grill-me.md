---
description: Get grilled with sharp clarifying questions before the agent plans the work
argument-hint: <task>
---
Before planning anything, interview me about this task until it is unambiguous:

$ARGUMENTS

How to run the interview:

1. Read the code you need to understand the task first, so your questions are specific. Do not
   create, edit or delete files, and do not run commands that change anything.
2. Ask with the `AskUserQuestion` tool, one batch at a time: at most four questions per batch,
   each with two to four concrete options, your recommended option first (say why in its
   description). Ask about what would change the plan: the goal and who it is for, scope and
   non-goals, constraints (compatibility, performance, security, deadlines), edge cases and
   failure behavior, and how we will know it works (tests, checks, acceptance criteria).
3. Make every batch build on my previous answers. Skip anything already answered, anything you can
   find in the code yourself, and anything that would not change the plan. Be direct: point out
   contradictions and risky assumptions.
4. Stop after at most five batches, or earlier when the answers are clear or I say "enough".
5. Then summarize the decisions in a few lines, enter plan mode with `EnterPlanMode` if you are
   not already in it, and present the plan with `ExitPlanMode`. Write the plan's work as a
   Markdown checklist (`- [ ] step`), one line per step, so I can edit the steps before approving.

If the task text is empty, ask me what I want to build in the first batch.
