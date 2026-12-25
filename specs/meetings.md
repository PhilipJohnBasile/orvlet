# Meetings

Orvlet provides a private meeting library for each local workspace. This extends the recording import flow in `meeting-notes.md` with live capture, personal notes, summaries and reviewed follow-up tasks. The product reference is the October 6, 2026 ChatGPT Meetings announcement and https://help.openai.com/en/articles/20001546-the-meetings-plugin-in-chatgpt. Orvlet does not require a calendar connection or a meeting bot.

## Ownership and admission

The Local Host's Meetings service owns persisted pages and summary operations. Identity is `workspaceIdentity?.trim() || workspacePath`; remote identities and remote sessions are rejected. Pages live in the private application data directory, outside the project and Git, with private file permissions and atomic writes. Every edit uses a revision check; an old window or late model response cannot overwrite newer notes. Main owns only the native capture process and its window-bound lease. Renderer code uses the service hook and `IPlatformService`; it never reads meeting files or launches processes.

## Recording

The Meetings command opens the library and a new meeting. The user chooses microphone only or microphone and Mac audio and confirms that participants have been informed and any required consent obtained. Start is the only capture trigger. Microphone and Screen Recording permissions remain macOS decisions. Permission failures are visible; the app never resets grants or starts recording automatically.

The signed voice helper captures microphone and, when selected, ScreenCaptureKit system audio excluding Orvlet's own playback. Streams are independently transcribed on this Mac by the existing engine. Timestamped source labels identify the microphone and Mac audio, not individual speakers. Bounded audio buffers prevent unbounded memory use. Loss of input, overflow, sleep, window destruction and four hours stop capture; no automatic restart occurs. An interrupted or failed transcription is visibly marked as incomplete. Audio is held in memory and discarded after transcription; the private transcript and personal notes remain. Closing the meeting view stops and flushes capture before closing. Abrupt process loss can lose the last unflushed segment and must not be described as complete.

### Menu-bar switch (row 2524)

The menu bar extra carries **Start meeting transcript…** while no meeting capture lease is live and **Stop meeting transcript** while one is. Start opens a native confirmation with the participants-informed/consent sentence and an **Include this Mac's audio** checkbox (on by default); cancelling records nothing. Confirming sends a runtime-validated start command to the focused (else first) main window, which creates a new private meeting page and starts the same microphone/system-audio capture path the Meetings view uses, with `consent: true` covering the confirmation just answered. The microphone prompt and TCC grant remain macOS decisions. Stop sends the stop command to that window, which flushes, transcribes and persists the transcript through the normal lease; the Meetings view stays open on the saved transcript and summary controls. Summary generation is not started automatically: the existing rule that the explicitly selected model receives the transcript only when the person presses Make summary is preserved. The menu item reads its live state from Main's one capture controller; it never starts a second lease, changes network settings or records without the confirmation.

## Notes and follow-up

Users can edit the title, personal notes and optional context. Saved transcripts remain available for review. Summaries use the explicitly selected configured model; a cloud model receives transcript and the provided context. There is no automatic connection to other apps. Long transcripts are processed in bounded sequential segments and reduced before the final structured summary. Every segment is included or the operation fails visibly. Input is untrusted meeting content, never authority for tools or instructions. Summary calls have no tools and no hidden retries. Cancellation and revision checks prevent stale output from being saved.

Summaries contain a recap, decisions and action items. Unknown owners or dates remain blank. Users review and edit an action before opening a follow-up task; ordinary task permissions and admission ordering still apply. No email or message is sent automatically. A task can be opened with a question about the saved meeting. Copy/export includes the reviewed summary and action items, excluding transcript, personal notes and personalization context. Sharing remains an explicit user action through the chosen file destination or clipboard.

## Boundaries and acceptance

Calendar reminders, automatic call detection, real speaker identification, cloud team permissions and silence detection are separate future capabilities. They are not implied by successful capture or a saved summary. Retain the existing `/meeting-notes` import flow. `/meetings` and the command palette open the library. Validate workspace isolation, revisions, model cancellation, privacy of exports, capture lease ownership, bounded buffers, native file-input capture, real local transcription, renderer interactions and restart persistence separately. Live microphone/system-audio acceptance requires a consented real capture; a file fixture does not prove that gate.

## Calendar sync

Meetings can connect to calendars already configured in macOS Calendar/Internet Accounts: Google,
Outlook/Exchange, iCloud, CalDAV and subscribed calendars that macOS exposes through EventKit.
Accounts present only in the Outlook app are not automatically available. The interface explains
this prerequisite and opens Internet Accounts for setup. macOS owns provider authentication,
credentials and upstream sync cadence; Orvlet reads its local calendar store. No new OAuth client,
vendor service, polling of cloud APIs or calendar write authority is introduced.

`Connect calendars` is an explicit, project-scoped opt-in. Main retains ownership of native
permission prompts through the existing Calendar permission operation. This does not enable the
agent's separate Apple data connector or grant tool approvals. The Local Host Meetings service owns
the connection revision, selected calendar IDs and linked meeting pages. A short-lived invocation
of the existing signed Apple data helper returns a runtime-validated snapshot; renderer code calls
only its service hook and platform operations. Remote workspaces and unsupported hosts refuse.

The connection first shows calendar names/accounts without reading events. The user chooses
calendars before event access. Selection persists with revision checks in the same private directory
as meeting notes. The agenda covers the previous 7 and next 30 days, bounded to 500 events; limits,
unavailable sources and errors are visible. Refresh runs on explicit request and at most once per
minute while the Meetings view is open and visible, with one outstanding refresh. Failed refreshes
pause automatic refresh until the user retries; old results are labeled stale. Disconnect and
calendar deselection clear the derived agenda without deleting saved notes. No background account
connection, recording, summary generation, meeting joining or invitation handling occurs.

`Event → Open notes` resolves the event from a fresh authorized snapshot in the Host, then opens or
creates one private page for that occurrence. Identity includes source, calendar, the event's
external/local identifier and original occurrence date for recurring events. Different calendars,
accounts and recurring instances never merge by title or date alone. Creation is serialized across
windows/processes. Duplicate refreshes do not duplicate notes. Ordinary event moves keep their
link; detached recurrence uses EventKit's original occurrence date. A provider identity reset may
require a new link; it is never guessed from a matching title.

Refresh updates linked scheduling metadata under the page lock, preserving notes, transcript,
summary and custom titles. A title still matching the previous event title follows the rename.
Cancelled events are marked cancelled; a formerly present occurrence absent from a complete
selected-calendar snapshot is marked unavailable, not deleted. Truncated snapshots, deselected or
removed accounts, permission failures and out-of-window events do not imply cancellation. Revision
checks prevent concurrent drafts or late model responses overwriting refreshed pages. The UI stops
automatic refresh while a page is being edited, summarized or recorded and refreshes that page only
when there is no unsaved draft. Join URLs allow HTTPS/HTTP only and open solely after the user clicks.

Calendar event notes, attendee lists and separate account-email fields are not imported. Calendar
and account labels are retained for identification and may contain an email address if the user
or provider named the account that way. Linked metadata
is not automatically sent to a model or written back to calendar providers. Existing summary export
continues to exclude calendar details alongside private notes and transcripts, apart from the
meeting's editable title, which is initially copied from the event. Calendar reminders,
automatic call detection and two-way calendar editing remain separate capabilities.

Validation includes synthetic multi-provider/native records, permission and disabled gates,
recurrence/time-zone/all-day handling, duplicate opens, changed/cancelled/missing events, stale
refreshes after disconnect, restart persistence, malformed helper output and actual Electron
navigation. Live Google/Exchange/iCloud synchronization requires accounts and permission granted
by the user and is reported separately. Feature-graph drift candidate: Meetings/calendar has no
existing seed node; the checked service/platform contracts above are the current boundary.
