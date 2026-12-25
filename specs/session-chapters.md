# Session chapters

## Goal

A long task is easier to navigate when its phases are named. The agent marks the start of a new
phase with a `MarkChapter` tool call, the user can pin any message as a chapter, and a slim chapter
rail at the left edge of the conversation lists both and jumps to them. Everything stays local.

## Agent chapters: `MarkChapter`

- Input: `{ title: string (1–80 characters, a short noun phrase), summary?: string (≤ 200) }`.
  Output: `{ status: "marked", title, summary? }`. The model sees
  `Chapter marked: "<title>". Continue with the current work.`
- The tool call is the record. It is stored with the session's events like every other tool call
  (so it survives relaunch, compaction of the model context and export) and the desktop derives the
  chapters from the conversation rows. Nothing else is written and nothing leaves the machine.
- Read-only, low risk, no approval, side-effect scope `session`, permission id
  `session.chapter.mark`.
- Registered only for main sessions of a protocol Host (the session has the Host's task port, the
  same gate as `SuggestTask`; not a subagent or workflow child): the plain CLI and ACP do not show
  chapters. It does not depend on the retired desktop presentation surface flag, which the desktop
  never sets.
- Compact prompt size never offers it: it is not in `COMPACT_PROFILE_TOOL_NAMES`
  (`specs/provider-neutral-models.md`), so the 8K Compact budget is unchanged. Full sessions offer it.
- The tool call renders in the transcript as a chapter divider (title, and the summary when given),
  not as a tool card. A failed or cancelled call is not a chapter.

## User chapters: Pin as chapter

- Every finished user message and every assistant turn's final text has **Pin as chapter** in its
  action bar; a pinned message shows **Unpin chapter** instead (`aria-pressed`). The chapter title
  is the first line of the message, trimmed to 80 characters.
- Pins are stored by the owning Host in its task index (`task_chapter_pins`, migration
  `0008_task_annotations`), keyed by the task's workspace key
  (`workspaceIdentity?.trim() || workspacePath`), the task id and the row key. A path alone never
  identifies a remote workspace, so two workspaces that share a path never see each other's pins.
- The row key is the row's canonical `entityId`, or `row:<rowId>` for rows written before entity ids
  existed (row ids are deterministic for a session's event log).
- A task holds at most 100 pins; the Host refuses more with an error the UI shows as a toast.
  Deleting a task deletes its pins.
- UI → Host: `IOrvletTaskService.listTaskAnnotations` and `setTaskChapterPin` (`title: null`
  unpins). The Host announces every change with a `workspace_task_annotations_changed` workspace
  event carrying the workspace and task id; each open view of that task re-reads. The task list is
  not refreshed by it. A failed pin or unpin shows an error toast and leaves the view unchanged.

## Chapter rail

- Shown at the top-left edge of the conversation when the task has at least one chapter, and — like
  the prompt navigator — only where the conversation keeps a side margin (container width ≥ 864px),
  so it never covers transcript text. When the pane's own chrome (workspace badge, agent chip, close
  button) floats at the top-left, the rail sits below it. Collapsed, it is a short column of up to
  four ticks (the active chapter's tick uses the brand color), so it never reaches the prompt
  navigator. It expands on pointer hover and on keyboard focus into a panel listing chapter titles
  (agent chapters with their summary, pinned chapters marked "Pinned"); like a popover, a pointer
  press or focus elsewhere, or Escape, collapses it, and switching tasks starts collapsed.
- The panel shows the first 6 chapters and **Show all N chapters** when there are more.
- Activating a chapter scrolls the transcript to its row (smooth unless reduced motion), loading
  earlier history first when the row is not loaded yet.
- Keyboard: the rail is a `nav` named "Session chapters" containing a list of buttons; Tab reaches
  it, arrow keys move between chapters, Enter activates, Escape collapses and returns focus to the
  rail button (without re-expanding it). The active (most recently scrolled past) chapter has `aria-current="location"`.
- Chapters are ordered by their position in the conversation. Pins whose message is in history
  not loaded yet are counted and listed once the history is loaded ("Load earlier chapters").

## Verification

- `apps/orvlet-cli/packages/core/test/session-annotation-tools.test.ts` (MarkChapter part): input
  limits, output, model text, registration gating.
- `tests/standalone-prompt-profile.test.ts`: Compact never offers MarkChapter/SuggestTask.
- `packages/services/test/taskAnnotations.test.ts`: pins per workspace key, limit, delete cleanup.
- `packages/ui/test/sessionChapters.test.ts`: chapter derivation from rows and pins, row keys,
  ordering, failed calls ignored, rail truncation.
- `packages/ui/test/chapterRailNavigation.test.tsx`: the real rail lists agent chapters and pinned
  prompts (a failed MarkChapter excluded), marks the current one, jumps to the chosen turn and row,
  and moves between chapters with the arrow keys; Escape collapses it.

## Bookmarks view (specs/app-ui-refresh-2026-10.md §6)

Pin as chapter is also the **Bookmark response** action (it toggles to **Remove bookmark**). The
rail panel has an **All chapters** and a **Bookmarks** view; Bookmarks lists only pinned messages by
their first line and scrolls to the chosen one.
