---
description: Research a question on the web and publish a cited Markdown report
argument-hint: <question>
skills: deep-research, dynamic-workflows
---
Use the `deep-research` skill (and the `dynamic-workflows` skill it builds on) to research this
question:

$ARGUMENTS

The user asked for a workflow by running /research, so launch one with the `CreateWorkflow` tool
(not the legacy `Workflow` tool, and not the `Agent` tool). Search with `WebSearch`, read sources
with `WebFetch`, and publish the report as the run's primary Markdown artifact. Every claim needs
a citation; mark claims that are not supported by two independent sources or one primary source
as unverified. If `WebSearch` is not available, say so and stop instead of answering from memory.
