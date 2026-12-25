# Guided study, flashcard decks and learning plans

Parity rows 1473 (guided study with learner calibration), 1474 (saved flashcard decks and practice
progress) and 1475 (learning and application planning workspace), from the
OpenAI release audit (`docs/parity-workstreams/receipts/openai-release-audit-2026-10-07/gaps.json`).
Everything is local: the Local Host stores the learner's data under the data root, no account or
hosted service is involved, and no card control sends anything to a model or the network.

## Ownership

```text
Settings → Personalization → Study calibration ─┐
Task menu → Output style ▸ Study ───────────────┤  UI hooks
orvlet-ui lesson card (local only) ──────────────┘
        │
        ▼
ILearningService (channel `learning`, Local Host only)      IOutputStyleService (Local Host)
  learner-profile-v1.json  ── personalizePrompt(study) ──▶   Study style prompt + calibration
                           ── refreshStudyTasks() ──────▶   session/setOutputStyle to open Study tasks
```

- **Pure logic**: `packages/shared/src/learning.ts`: the calibration format, bounds, labels, the Study
  style text and `studyPromptWithCalibration`.
- **Host**: `packages/services/src/learning/` (`ILearningService`, channel `learning`). Registered
  only on the desktop Local Host, like output styles. Remote workspaces receive no Study calibration.
- **UI**: `packages/ui/src/settings/StudyCalibrationSettings.tsx` and the lesson card
  (`packages/ui/src/visualization/interactiveAnswerLessonModel.ts`, `InteractiveAnswerLesson.tsx`).

## Study mode (row 1473)

Study is a built-in output style (`study`, specs/personalization.md, "Output styles"). Choosing it as a
task's style in the task menu, or as the default style, is the study-mode switch. The switch changes only
the runtime's output style section and per-turn reminder from the next turn. The conversation, its
history and the task are unchanged, and switching back to another style or Default keeps the same
conversation.

The Study style asks the model to calibrate first, teach in small stages, check understanding, give the
smallest useful hint before a solution, reveal final answers only when the learner asks (or as the
calibration allows), and leave study behavior when asked. Before judging an answer, the model must
verify it (for example by substituting it back) and never call a wrong answer correct. After a
wrong answer it says so plainly, gives the next hint in the learner's hint style (a different
worked example when that is the preference), and asks again, without the full solution. Every
tutoring reply ends with a question for the learner. While the learner is uncalibrated, the
calibration section tells the model to reply only with one or two questions about the learner
(prior knowledge and what they want to be able to do), with an example question, and to teach
nothing yet. These rules come from the graded real-model runs (row 1473 receipt). It also
describes the lesson card, so only Study tasks are taught that card.

### Learner calibration

The learner sets it in Settings → Personalization → **Study calibration**:

| Field | Values |
| --- | --- |
| Level | Just starting, Know the basics, Confident (filling gaps) |
| Learning goal | One line, at most 300 characters (whitespace runs collapse to one space) |
| Hints | A small nudge, Step by step, A similar worked example |
| Show answers | Only when I ask, After I have tried |
| Corrections | At most 12 one-line corrections of up to 300 characters, newest last; the oldest is dropped |

- **File**: `{dataRoot}/learning/learner-profile-v1.json`, mode 0600, written atomically under the shared
  file lock. It holds only `{ version: 1, level, goal, hintStyle, reveal, corrections[{id,text,at,source?}],
  updatedAt }`. `source` (`{ taskId, messageId?, sentAt }`) is present only on a correction taken from a
  message (below). A file that cannot be read or does not match the format is preserved, and every read or
  change reports the error. It is never reset on its own.
- **Memory from the latest message**: Study mode never infers or stores memory on its own. In a task
  whose effective style is Study, the task menu (Advanced) offers **Remember my last message**. On that
  click the Local Host (`ILearningService.rememberLatestUtterance`, local projects only, a remote
  identity is refused) reads the task's recorded history through its task service and takes the
  learner's latest message: the last user message that is not a timeline marker, whether it was
  typed or dictated. That is the accepted latest utterance. An earlier message, a cut-off utterance
  the learner followed with another message, and anything the model wrote are never used. The
  message's text (whitespace collapsed, at most 300 characters; a longer one is refused with a
  pointer to Settings) becomes a correction with `source` naming the task, the message id and when it
  was sent. Remembering the same message twice is refused. The correction is then like any other: it
  is shown in Settings marked "from your message in a Study task", reaches open Study tasks from their
  next turn, survives a restart, and **Remove** deletes it. A later message remembered from the same
  task is added after it, so the newer one wins.
- **Inspect and reset**: the settings section shows the saved values, the corrections and the file path.
  **Reset calibration** deletes the file. Study tasks then go back to asking about level and goal.
- **Hint styles** become explicit instructions in the calibration section:
  - a small nudge: one sentence, then the learner tries;
  - step by step: one small step at a time, which the learner does;
  - worked example: every hint starts with a similar problem with different numbers, solved step by
    step.
- **Delivery**: the output style service resolves the Study style's prompt through
  `personalizePrompt`. That appends a "Learner calibration" section, or a note that the learner has not
  calibrated, to the built-in Study text. The result stays within the protocol's 8,000-character output
  style limit, leaving out the oldest corrections first. A custom style file named `study` is refused as
  a built-in name, so personalization applies only to the built-in style.
- **Study turn reminder**: every Study turn's reminder, next to the learner's message, also carries
  the core rules and the corrections. The output style service asks `personalizeReminder` for the
  Study style; the Local Host answers with `studyTurnReminder`: one "Study rules for this reply" line
  (uncalibrated: the whole reply is one or two questions about the learner, no steps or hints yet;
  calibrated: check a given answer first and say plainly whether it is right, give the final answer
  only when the learner asks, "just tell me the answer" counts, or after an attempt when the reveal
  choice allows it, otherwise one hint or step in the preferred style ending with a question), then
  "The learner's corrections (newest last) apply to this reply, including any hint, practice problem
  or lesson card:" with one line per correction. At most 4,000 characters, oldest corrections left
  out first. The protocol's output style config carries it as the optional `reminder` (at most 4,000
  characters), and the runtime appends it to its one-line "Study output style is active" reminder.
  Reason (row 1473 receipt): with the corrections only in the system prompt, Qwen3-8B ignored them
  when it wrote the next practice problem (runs 6 and 7); inside the real app, with the full runtime
  prompt and tools, it solved the problem at once and ignored calibrate-first (app run 1). With the
  rules and corrections in the turn reminder it followed them (runs 8 to 11, app runs 2 to 5, see the
  receipt for which cases passed). Like every turn reminder, a sent reminder stays in that turn's
  history, so later requests (also after leaving Study) still show the corrections of earlier turns,
  as they show the learner's own earlier messages. Removing a correction or resetting the
  calibration keeps it out of the system prompt and every later reminder; it does not rewrite
  earlier turns. The calibration section also says the corrections apply to later practice and lesson
  cards, and that a lesson card's fence is `orvlet-ui`, never `json`.
- **Open tasks**: the output style service records each task it resolved or set (from the
  runtime-preferences target or the task menu reference) in memory, at most 500, oldest dropped. After
  any calibration change, `refreshPersonalizedStyle("study")` re-sends the current Study prompt with
  `session/setOutputStyle` to every recorded task whose effective style is still Study. A runtime that is
  not open reports `applied: false` and reads the calibration from the runtime preferences when it
  starts. The settings toast reports how many open tasks took it.

### Lesson cards

`lesson` is an `orvlet-ui` card type (specs/intelligent-answers.md). Only the Study style describes it,
not the Full, Compact or Minimal interactive-answer guidance, so it is not part of the general
interactive-answer qualification set.

```json
{"id":"slope","type":"lesson","title":"Slope","steps":[{"id":"q1","question":"…","options":["1","2"],"answer":1,"hints":["…"],"explanation":"…","next":{"correct":"q2","wrong":"basics"}}]}
```

- 1–12 steps with unique ids. Each step has a question, 2–8 single-line options, a valid 0-based answer,
  1–4 hints (500 characters each) and an explanation. The optional `next.correct` and `next.wrong` must
  name another existing step (never the step itself). Unknown keys are refused with their path.
- **Check**: a wrong choice keeps the step open ("Not yet"). The explanation and the answer stay hidden,
  and the learner chooses again. A right choice shows the explanation and settles the step.
- **Hints before reveal**: hints open one at a time. **Reveal answer** is disabled until every hint of
  the step is open. Revealing settles the step and shows the answer and explanation.
- **Branching**: Continue after a right answer follows `next.correct`, else the following step. After a
  reveal it follows `next.wrong`, else the following step. A step with a missed check and a `next.wrong`
  offers **Try an easier question** before it is settled. With no following step, the lesson finishes
  and shows a tally (first try, after help, revealed or easier step), plus **Start again**.
- State lives in the answer interaction store (ephemeral, scoped to the answer, like other cards). It is
  re-validated against the record on every read. History is capped at 50 entries.
- No control makes a model, platform, tool or network call, and the card has no `form` element.

## Flashcard decks (row 1474)

### Flashcards cards

`flashcards` is an `orvlet-ui` card type. The Study style describes it, and Full guidance mentions it:

```json
{"id":"plants","type":"flashcards","title":"Plant basics","sources":[{"id":"notes","label":"Plant notes","path":"notes/plants.txt"}],"cards":[{"id":"c1","front":"…","back":"…","source":"notes","quote":"…"}]}
```

- 1–50 cards with unique ids. Front and back are each 1–1,000 characters. A card may cite a listed source,
  optionally with a one-line quote of up to 300 characters (a quote needs its source).
- Up to 20 sources, each with a unique id, a one-line label and a relative path inside the project:
  no leading `/`, drive letter, backslash, `.` or `..` segment, or empty segment.
- In the card, practice is local and ephemeral: flip, **I knew it** / **I missed it** (only after
  flipping), counts, the source citation on the back, and **Practice again**.
- **Save as deck** appears only in an assistant answer of a local project (no remote identity or
  session) when the Local Host offers the learning service. One click sends exactly the card's
  definition (`createDeck`). After saving, the card offers **Open saved deck** instead of a second save.
  Nothing is sent to a model.

### Deck owner and storage

- `ILearningService` deck methods, Local Host only. Every call names the owning task: `{ workspacePath,
  workspaceIdentity?, taskId }`. The owner key is `workspaceIdentity?.trim() || workspacePath`. A deck
  whose owner key or task differs reads as "There is no such deck in this task." The same happens for
  an id that is malformed or unknown, and the content is never returned. A remote identity is refused.
- One private file per deck: `{dataRoot}/learning/decks/deck-<16 hex>.json`, mode 0600, written
  atomically under that file's lock. It holds owner, title, sources (`id, label, path, sha256, size`),
  cards, progress (`order`, `position`, `results` known/missed, optional `shuffleSeed`, `practicedAt`),
  an optional `reminder` (`automationId`, `cron`), and timestamps. A damaged file is counted in the
  list, preserved, and reported on every read or change of that deck.
- A task keeps at most 50 decks; a deck keeps 1–200 cards.

### Sources

- On save, each source must resolve (after symlinks) to a regular file inside the project's real path,
  at most 5 MiB. Its SHA-256 and size are recorded. Anything else refuses the whole save.
- On every read, each source is checked again and reported as `ok`, `changed` (different content) or
  `missing` (deleted, moved, replaced by a link out of the project, or too large). A card citing a
  missing source is returned without its quote, so the saved excerpt is withheld while the learner's
  own card text stays. **Remove** on a source deletes it and every quote and citation taken from it
  from the deck file.

### Practice and editing

- The deck dialog (task menu → Advanced → **Flashcard decks…**, or **Open saved deck**) lists the task's
  decks and shows the selected one.
- Practice shows the card at `order[position]`. Flip, then **I knew it** / **I missed it** stores the
  outcome. Marking the current card advances the position, so closing the dialog, the window or the
  app and reopening resumes at the next card. **Shuffle** draws a new seed, stores the shuffled order
  (seeded mulberry32 Fisher–Yates), and starts the pass from the first card. Known/missed marks are kept
  and are shown as "Last time". **Start over** returns to the first card.
- Cards can be edited, added (they join the end of the order) and deleted (their marks go too, and the
  position keeps its place). The last card cannot be deleted; delete the deck instead. Renaming
  normalizes whitespace.

### Practice reminders

- A reminder is an automation in the existing scheduler (`specs/scheduled-tasks.md`), so no second
  scheduler exists. It is created only by the learner's explicit **Schedule reminder** click with a
  preset time (every day 18:00, weekdays 07:30, Sundays 10:00). It is bound to the deck's own task
  (`targetTaskId`, created through the Host-internal `createTaskBoundAutomation` port), recurring, with
  missed runs skipped. Its prompt names the deck title, card count and id, and never includes the card
  contents.
- The deck keeps the automation id. **Pause**/**Resume** toggles the automation's enabled state.
  **Cancel reminder** deletes it. A deck has at most one reminder. Deleting the deck deletes its reminder
  first. A reminder removed in the Automations view shows as "removed from Automations" and can be
  cleared.

## Learning plans (row 1475)

A plan keeps a project's learning goals, the institutions or programs the user selected, and the
requirements, deadlines, aid and fee-waiver tasks and next steps for them. Each item has a source
date and a correction path. Nothing in the planner submits an application or writes to a calendar
service. The only external output is a calendar file the user saves.

- **Owner**: `ILearningService` plan methods, Local Host only. Plans belong to the project key
  `workspaceIdentity?.trim() || workspacePath`, and another key reads "There is no such plan in this
  project." A remote identity is refused. Files: `{dataRoot}/learning/plans/plan-<16 hex>.json`, private,
  atomic, under that file's lock. A damaged file is preserved and counted. Limits: 20 plans per project,
  20 goals, 20 institutions or programs, 200 items.
- **Item**: kind (requirement, deadline, task, financial aid, fee waiver, next step), title,
  institution or program, date (`YYYY-MM-DD`, a real date) with a state, `confirmed`, `unverified` or
  `unavailable` (an unavailable date has no due date; the other states require one), an optional source
  (label, link or note, the date it was checked), prerequisites and notes. Status is open, done ("Marked
  done by you") or cancelled. There is no "submitted" state, and nothing in the planner or its export
  claims a submission.
- **Corrections**: saving a changed item records each changed field (`from` → `to`, time) in the item's
  history (the last 10). A change to the title, date, date state or institution increments the item's
  revision, as does a status change or renaming its institution.
- **Review** (`reviewPlan`, pure, with the client's local date): conflicting deadlines (the same
  institution and the same normalized title with different dates; both stay listed until the user
  corrects one to the same date or cancels one), unavailable dates, an item due before an unfinished
  prerequisite, a missing or cancelled prerequisite, overdue open items, sources checked more than 180
  days ago, and suggested items waiting for review. The review is shown on every read; nothing is
  resolved automatically.
- **Suggestions**: a `plan` answer card (Full guidance) shows suggested goals, institutions and items
  with their dates, date states and sources. **Review in a learning plan** opens the planner with the
  suggestion pending. **Add to “plan”** stores every item as `suggested`, unreviewed. Clashing ids get a
  suffix, institutions merge by name, and duplicate goals are skipped. An unreviewed item is excluded
  from the review's conflicts and from export, cannot be marked done or cancelled, and is shown as
  "Suggested, not reviewed" with **Accept** (it joins the plan) and **Reject** (it is removed).
- **Calendar export** (`Export to calendar file (.ics)…`, only on that click):
  1. `preparePlanExport` builds the text from the plan as it is now and changes nothing. It returns
     the events, the held items with reasons ("Not reviewed yet", "No confirmed date", "Conflicting
     deadline") and the plan state it used.
  2. The UI saves the text through the platform save dialog (`IPlatformService.saveFile`). A cancelled
     or failed save records nothing and says so.
  3. After a successful save, `recordPlanExport` records each exported item's revision, date and
     status. It refuses if the plan changed since step 1, and the user exports again.
  - Each event is an all-day VEVENT with a stable `UID` (`<plan id>-<item id>@orvlet.local`),
    `SEQUENCE` = the item's revision, `STATUS` CONFIRMED or TENTATIVE (unverified date), and a
    description naming the source and "Planning reminder only; Orvlet did not submit anything." Text is
    escaped, and lines are folded at 75 octets (RFC 5545).
  - **Reconciling cancellation**: a cancelled item that the last export wrote as open is written once
    more with `STATUS:CANCELLED` and a higher `SEQUENCE`, so an importing calendar drops it. Each item
    shows its export state: in the calendar file, changed since export, or export again to remove.
- **UI**: task menu → Advanced → **Learning plans…** (local projects), or the plan card. The dialog
  lists the project's plans, creates a plan, and edits goals (add, done, remove), institutions or
  programs, and items (add, correct, mark done, cancel, reopen, accept or reject). It shows the review
  and the export.

## Menu entries that open dialogs

Dialogs opened from the task header menu run their action after the dropdown has closed
(`DeferredDropdownMenuItem` / `deferAfterMenuClose`, `packages/ui/src/components/ui/deferAfterMenuClose.tsx`).
A modal dropdown sets `pointer-events: none` on the body until it unmounts. A dialog opened before
then restored that value on close, leaving the window unclickable. The real-app audit
`tests/fixtures/task-menu-dialogs-pointer-events.mjs` opens every dialog entry of the header menu and
the sidebar task context menu, closes it, and requires the body to accept pointer events again.

## Acceptance (row 1473)

- Shared and service tests: calibration bounds and normalization, the private file and its mode,
  persistence across a new Host instance, invalid and unreadable files preserved, the Study prompt with
  and without calibration, the prompt limit with the oldest corrections left out, corrections and reset
  re-sent only to open Study tasks, a task switched away from Study no longer refreshed.
- Lesson tests: parser accepts the fixture and the Study example and refuses each invalid shape with its
  path. Right/wrong branches, the easier-step offer, hints one at a time, reveal only after all hints,
  settled steps immutable, finish tally, restart and hostile stored state. The real answer block with no
  network or form.
- Real Electron (isolated profile, scripted loopback model): calibrate in Settings, switch a task with
  history to Study and check that the next model request carries the Study section and calibration with
  the earlier turns kept. A correction reaches the open task's next request. Restart, then check that the
  calibration and the task's style are kept. Walk the synthetic lesson through wrong, hint, easier step,
  right and reveal, then switch back to Default with the conversation kept.
- The task menu's Output style trigger carries `data-output-style` (the effective style) and
  `data-output-style-loaded`. The second is `"false"` until this task's stored style has been read, so
  `data-output-style="default"` before that is only a placeholder. A reply that arrives after the menu
  moved to another task is dropped. Acceptance reads the style only after the loaded marker is `"true"`.
- Dictated speech in the same Electron run (voice test mode of an unpackaged build, never the
  microphone): Settings → Voice uses Local Whisper with Silero VAD, and `ORVLET_VOICE_TEST_AUDIO_FILE`
  names a `say` recording that the fixture rewrites between two dictations. The first dictation is
  stopped with the composer's mic button partway through a disfluent, accented utterance (a cut-off
  utterance). The second is a complete utterance that corrects the learner's progress and goal. Both
  are sent from the composer into the Study task and both must reach the model. **Remember my last
  message** must store the second, dictated message (not the cut-off one) with its task and message id.
  It must survive a restart, and **Remove** must delete it.

## Acceptance (row 1474)

- Service tests: save from a project file with recorded hashes, private mode, a new Host instance;
  refusal of `..`, absolute, missing, directory and symlink-out sources, unlisted citations and remote
  identities. Edit/add/delete, outcomes, shuffle with marks kept, the order and position restored by a
  new instance, delete keeping the place, start over, rename. Other task, other project, same path with
  another identity, traversal and unknown ids. Changed and missing sources, a withheld quote, source
  removal purging the file. A reminder bound to the task without card contents: one only, pause/resume,
  cancel, removed in Automations, deleted with the deck. Damaged files preserved. The shuffle is
  reproducible.
- Card tests: the parser and its refusals, local flip/mark/citation without saving, a single exact
  save, and no save without a local assistant scope or the service.
- Real Electron (isolated profile, scripted loopback model, a synthetic sample file written by the
  fixture): stream a flashcards card, save it, edit/delete/add cards, mark outcomes, shuffle, restart and
  resume at the same card and order. Another task cannot list or open the deck. Deleting the source
  file withholds its quote. Schedule, pause and cancel a reminder, check it in the scheduler database,
  then delete the deck and check its reminder is gone.

## Acceptance (row 1475)

- Service and pure tests: a private plan file reopened by a new instance. Conflicting deadlines,
  unavailable dates and an item due before its prerequisite reported until corrected or cancelled.
  Corrections with field history and revisions. Date validity and rules. Project isolation and remote
  refusal. Suggestions kept unreviewed, merged without replacing ids, accepted or rejected, and no
  status change before review. Export preparation writes nothing and holds unresolved items, with
  stable UIDs, sequences, tentative unverified dates, folding and escaping. A record refused after a
  change. A cancelled exported item written once as cancelled. A damaged file preserved. Overdue and
  stale sources.
- Real Electron (isolated profile, scripted loopback model): build a synthetic plan in the dialog
  with conflicting deadlines, review and correct it, add an answer's suggested items and accept or
  reject them, cancel the save dialog (nothing recorded or written), export to a stubbed save path and
  check the file, restart and reopen. Cancel an exported item and export again with `STATUS:CANCELLED`,
  with no other external write.

The scripted model makes no tutoring-quality claim. A real model following the Study instructions is
a separate qualification.
