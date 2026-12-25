---
description: Split a goal across parallel workers with exclusive file ownership, then verify until green
argument-hint: <goal>
skills: teamwork, dynamic-workflows
---
Use the `teamwork` skill (and the `dynamic-workflows` skill it builds on) to run this goal as a
team of subagents:

$ARGUMENTS

The user asked for a workflow by running /teamwork, so launch one with the `CreateWorkflow` tool
(not the legacy `Workflow` tool, and not the `Agent` tool). Follow the skill's script shape: a
planner splits the goal into sub-tasks with exclusive file ownership, workers run in parallel,
and a verify-until-green loop re-runs the project's checks with a round cap. Keep the caps at the
top of the script so the user sees them in the confirmation. When the run finishes, report what
was verified and what was not.
