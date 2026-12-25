# Larger tasks from any chat (rows 2770, 2777)

## Goal

Any chat can take a larger job — a report, spreadsheet, presentation, document, code change or
analysis — without the user switching to a task mode first. The composer offers the mode, the plan
is the task's existing Plan mode, and the work runs in the same thread with the same tools,
approvals, model choice, project files, connectors and skills.

## Local classifier (rows 2770 and 2777)

`classifyLargeTask` (`packages/shared/src/large-task.ts`) is a pure local classifier: deliverable
words (report, spreadsheet, presentation, document, code, analysis), more than one deliverable,
multi-step wording, a long brief and a requested file each add to a bounded score. A score of 0.5 or
more is a larger task. It makes no model request and no network call, so the mode choice is the same
on every Mac and is not influenced by a cloud model.

When the send would be a larger task and Plan is off, the composer shows one offer above the input:
the deliverables the classifier saw, **Plan first**, **Answer directly**, and **Not now**. The
caption says the choice was made on this Mac by the local classifier with one tap to override. No
text is sent while the offer is open; the draft and attachments stay. **Plan first** sends the same
message with the existing Plan marker on; **Answer directly** sends it unchanged. The user can also
turn Plan on or off with the existing mode control before or after the offer.

The offer is not shown for slash commands, local commands, background quick actions, design
selections, or a message already sent with Plan on. A short question or a greeting stays a chat.

## Plan, tools and approvals

The plan is the existing Plan mode (`specs/plan-approval.md`): the model writes the plan,
`ExitPlanMode` asks for approval, block comments and step editing work, and the approved steps
become the task's todo list. The rest of the turn uses the task's normal permission mode, approvals,
model, project files and MCP connectors and skills. Nothing is copied to a second thread or a
separate task.

## Local verification (row 2777)

`verifyPlannedTask` (`packages/shared/src/large-task.ts`) checks the projected plan and the recorded
tool calls on this Mac: the task wrote a plan, every plan step is complete, at least one deliverable
tool completed (`present`, `CreateDocument`, `Write`, `Edit`, `MultiEdit`, `ApplyPatch`) and no tool
call failed. The conversation bottom dock shows **Checked on this Mac** with the result: a verified
line, or **Needs review** with the failing checks. It is computed from facts the runtime already
published; it makes no model request and no network call.

A task is never described as verified when the plan has no steps; an ordinary chat shows no
verification line. Verification does not replace the model's answer, execute tools, or change the
task's status; it tells the user whether the recorded result matches the plan.

## Local-only guarantee

The classifier, the verifier and the offer are local. Nothing leaves the Mac unless the user chose
a cloud model in the composer's existing model picker; a local model keeps the whole task, its
files and tool results on this Mac. The offer itself never uploads the prompt or attachments.

## Verification

- `packages/shared/test/largeTask.row2770.test.ts`: report/spreadsheet/presentation detection, a
  short chat, a long multi-step brief, and the verifier's complete/incomplete cases.
- `tests/fixtures/large-task-from-chat-real-app.row2770.mjs`: the real desktop app with a scripted
  loopback model: an ordinary chat asks for a report, the offer appears, **Plan first** sends in
  Plan mode, the plan is approved, the file and `present` card are produced, and the local
  verification line reports the completed plan. The same run records no external network request
  and, for row 2777, the classifier/verifier are exercised on this Mac.
