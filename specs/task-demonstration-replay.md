# Task demonstration record and replay

Built as routines: see `specs/routines.md`. A task's browser and computer-use actions are saved
with `SaveRoutine` as `.orvlet/routines/<name>.json` plus a project skill, and replayed with
`RunRoutine`, every step approved again. The earlier work-in-progress simulation described here
was removed on 2026-09-29.

Recording a person's own clicks and typing (outside an agent task) needs input monitoring of
other apps (Accessibility / Input Monitoring permission) and is not part of this design; the
built-in browser's own tabs are recorded through the agent's actions only.
