# Local insights report from your own task history (ledger row 1653)

On demand, Orvlet builds a report about how the user works, from their own recorded tasks, on this
Mac. Nothing is uploaded.

## Analysis (`packages/services/src/insights/taskHistoryInsights.ts`, pure)

`analyzeTaskHistory(tasks, { now, sensitiveTopics?, since? })` reads each task's messages and tool
parts (the same session snapshot the task index already reads) and returns:

- **Projects and time**: tasks per project and active minutes, summed from gaps of at most 30
  minutes between the task's message and tool timestamps (longer gaps are idle time).
- **Tools**: calls and failures per tool. **Commands**: shell commands by program (with the
  subcommand for package managers and build tools: `pnpm test`, `git commit`), runs and failures.
- **Frequent failures**: the ten most frequent failing tool/command pairs with one example error
  line, secret-redacted, at most 200 characters.
- **Approval friction**: tool calls the user declined (an error saying denied, declined, rejected or
  not approved), in total and per tool; a declined call is not counted as a failure.
- **Most active days and hours**: tasks per weekday and active hours per hour of the day, local time.

Left out, and counted as left out: temporary chats (`temporary: true`, `specs/temporary-chat.md`)
and any task whose title or messages mention a topic the user marked sensitive in memory.

## Optional model section

- Shown only after the user presses **Generate** and only with the model the user chose (a local
  model or their own key). `generateInsightsObservations(report, complete)` sends the aggregate
  report only — counts, names of projects, tools and commands — never transcript text or failure
  examples. It asks for at most five observations and four suggested instruction or skill changes
  as JSON, ignores `<think>` blocks, bounds every string, and fails visibly when the reply is not
  usable. Suggestions are text; nothing is changed automatically.

## Report file

- `renderInsightsReportHtml(report, observations?)` produces one self-contained HTML page: inline
  styles, a `default-src 'none'` Content-Security-Policy, no scripts and no external resources,
  every value escaped. `saveInsightsReport(directory, html, now)` writes
  `insights-<date>.html` (then `-2`, `-3`…) with mode 0600, never overwriting, for opening as a
  local artifact.

## Host and Settings (Settings → Insights)

- `IInsightsService` (channel `insights`, `packages/services/src/insights/insightsService.ts`) on the
  Local Host that owns the project. `buildReport({ workspacePath, workspaceIdentity?, since? })`
  lists the project's saved tasks through the workspace agent (`listSessions`, at most 200, newest
  first) and reads each snapshot (the user pressed Build, so the read may start the project's
  agent). Temporary chats are never listed; tasks the user hid from memory (task exclusions in the
  project memory folder's `.memory-state.json`) count as excluded, and its phrase exclusions are the
  sensitive topics. The report is kept in memory under a `reportId` (the latest five) and returned;
  no model is called.
- `generate({ reportId })` runs `generateInsightsObservations` with the model the user chose for
  the workspace (the preferred selection) through the workspace agent's `generateWorkspaceText`
  (the same path as commit messages; no tools are offered). The result names the model that
  answered.
- **Grounding.** `groundInsightsObservations(report, observations)` drops an observation or a
  suggestion that contradicts the recorded facts: a number that is not one of the report's counts,
  minutes or hours (or a whole-percent ratio of two of them); a weekday with no recorded task, or a
  weekday called the busiest/most active that is not the busiest; an hour of the day with no
  activity. The dropped count (`droppedClaims`) is shown with the model section.
- `save({ reportId })` renders the report (with the observations, when generated) and writes
  `insights-<date>.html` under `<orvlet data root>/insights/`, returning the path; the view then
  opens it as a local HTML artifact when an artifact opener is available, else reveals it in Finder.
- Settings → **Insights** (agent capabilities group) for the active local project: **Build report**,
  the report view (projects and time, tools, commands, frequent failures, declined calls, active
  days and hours, what was left out), **Generate** (model-written section, labelled as such, with the
  model name and the dropped-claim count) and **Save as HTML**. A remote project says that its
  history lives on the remote host.

## Verification

- `packages/services/test/insightsService.row1653.test.ts`: the Host service lists and reads the
  project's tasks, leaves out hidden and sensitive tasks, Generate goes through
  `generateWorkspaceText` without tools, contradicting claims are dropped, save writes a new file.

- `packages/services/test/memoryInsightsSecondLook.v508.test.ts` (scripted model): counts for
  projects, tools, commands, failures and declined calls, active days and hours, temporary and
  sensitive tasks absent, no model section before Generate, Generate sends no transcript text,
  saving never overwrites.
- `packages/services/test/memoryInsightsSecondLook-real.v508.test.ts` (opt-in, real local model
  through the Orvlet Engine on loopback): correct counts on five recorded tasks, the temporary task
  absent, the model section appears only after Generate, and every request went to the loopback
  engine.
