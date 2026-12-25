# Educator-led learning sessions with scoped progress (row 1534)

Local-first equivalent: the teacher's Mac owns the lesson; learners and observers join from their own
devices on the user's network through the LAN member relay (specs/lan-member-relay.md). No accounts or
school service.

## Ownership

- **Owner**: `ILessonService` (channel `lessons`, `packages/services/src/lessons/`) on the teacher's
  Local Host: one private file per lesson `{dataRoot}/lessons/lesson-<16 hex>.json`, owned by the
  project key `workspaceIdentity?.trim() || workspacePath`; a remote identity is refused and another
  project's lessons are not found. Pure rules and views: `packages/shared/src/lesson-sessions.ts`.
- **UI**: command palette → **Lessons…** (`LessonsDialog`).

## Lesson

Materials are text files inside the project (SHA-256 recorded; the dialog shows changed or missing
files). Up to four **tracks** give differentiated practice: each has a goal and practice items with a
prompt, the teacher's answer key (never sent to learners or observers), accepted alternatives and a
cited passage that must be in the material when saved. Changing practice content makes a new
**revision**. The **roster** has learners (each on one track) and observers.

## Who sees what

| | Lesson, materials | Own track (no key) | Own answers, feedback, notes | Others' answers | Progress counts |
| --- | --- | --- | --- | --- | --- |
| Teacher (the dialog) | yes | all tracks with keys | every learner's | yes | yes |
| Learner | yes | yes | yes | no | own only |
| Observer | title only | no | no | no | every learner |

Every learner's view states who sees what, names the observers, and says that nobody in the lesson sees
their other Orvlet tasks, chats, files, memory or screen. No route reaches anything outside the lesson.

## Practice and feedback

`POST submit {itemId, answer, lessonRevision}`: an item outside the learner's track answers 404; an
answer built on an earlier revision answers 409 (a delayed update cannot land on changed practice).
Feedback compares the answer with the key (case, spacing and trailing punctuation ignored), links the
cited passage of the material, and is always marked provisional: "not a grade or a judgment of
ability". No model estimate is used, and nothing decides access to education. Answers to an earlier
revision stay, marked. Teachers can add a note visible only to that learner.

## Lifecycle

Revoke (one person's access ends at once; their answers stay with the teacher), cancel (everyone's
access ends; 410), delete (file removed; access ends), reconnect (a dropped long poll resumes with the
same token), restart (lessons persist; the teacher listens again and re-issues codes for the same
roster entries, whose progress continues).

## Verification

`tests/lesson-sessions-row1534.test.ts` (6) with two pinned learners on different tracks and a pinned
observer. Not run: the Electron dialog, the member page in a browser, a two-Mac LAN run, and any
evaluation of explanation, speech or learning quality (no model output is part of this feature).
