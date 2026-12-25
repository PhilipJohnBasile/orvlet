# Rooms: conversations between models

## Goal

A **room** lets two or more models talk to each other, one at a time, with the user watching or
taking part ("1:1" is two models, "1:1:1" is two models and the user). Any configured model can take
part, cloud and local mixed: configured providers, Orvlet Engine models and Apple Foundation Models.
A room is a conversation, not a task: by default nobody can run tools, change files or reach the
network except the model requests themselves.

Related: `specs/provider-neutral-models.md` (model selection, Prompt size), `specs/tool-approvals.md`
(approval wording), `specs/local-model-agent-aids.md` (memory admission), `specs/change-review.md`
(the read-only tool loop this feature reuses), `specs/model-cost-and-budgets.md` (prices).

## Ownership and event order

- **Local Host** (`packages/services/src/rooms`, managed module `rooms`) owns every room: its
  configuration, transcript, run state, turn scheduling, stop conditions, persistence and the one
  model request in flight. It is the only writer of room files. A room belongs to the window's local
  Host; rooms are not offered for a remote workspace (the setup refuses a remote project).
- **Agent process** (the project's agent runtime, reached through the Host's existing
  `IOrvletAgentService` connection over stdio) runs one participant turn per request
  (`workspace/roomTurn`): it maps the transcript to that model's messages, trims it to that model's
  context window, streams the reply back as `workspace/roomTurnProgress` notifications, and (only
  when the room allows tools) runs the read-only tool loop. It keeps no room state between requests.
  `workspace/roomTurn` starts in request order but does not hold the agent's request queue: turns run
  alongside each other and the project's task requests, so a room never stalls the user's tasks, and
  the speakers of a live room really generate at the same time. `workspace/roomTurnApproval` is
  dispatched at once, like `workspace/cancelGenerateText`, because the turn it answers is waiting.
- **Local endpoints hold back the first 256 characters** of a reply (the adapters' `<think>` tag
  detection, `specs/provider-neutral-models.md`), so a short reply from a local model appears only
  when it is complete. Cloud replies stream from their first token.
- **Renderer** (`packages/ui/src/rooms`) shows the Host's snapshots and sends commands through
  `IRoomService` (channel `rooms`). It never keeps a second copy of the transcript; streaming text is
  a projection of the Host's `onDidStreamRoom` events and is replaced by the next snapshot.

Order of one turn (operation id `room:<roomId>:<turnId>`, chosen by the Host):

1. The scheduler picks the speaker (below). The snapshot shows the speaker as `thinking` and a
   placeholder message with status `streaming`.
2. The Host calls `workspace/roomTurn` with the room framing, the neutral transcript, the latest room
   summary and the participant's model selection.
3. The agent emits `{ operationId, kind: "delta", text }` (and `tool` / `approval` progress when tools
   are on). The Host forwards deltas for the current turn only; the speaker becomes `speaking` at the
   first delta. A delta for an operation the Host no longer runs is ignored.
4. The result (text, usage, cost when the model is priced, context note) completes the message. The
   Host evaluates the stop conditions, persists the room and schedules the next turn (unless paused,
   stepping, waiting for the user or stopped).

Stop, pause and quit abort the in-flight request through `workspace/cancelGenerateText` with the
same operation id (the existing early-cancel memory covers a request that has not started). A late
result of an aborted turn is dropped; the partial text stays in the transcript marked "stopped".

## Participants

- 2 or more **model participants** and optionally **the user** ("You"); the count is the user's
  choice. **There is no fixed participant cap** (decided 2026-10-20, row 1599: debate
  rooms have no fixed participant cap; the former `ROOM_MAX_MODEL_PARTICIPANTS` = 64 bound is
  retired). A room seats as many model participants as the user adds: configuration validation
  never refuses a roster for its size alone, and the setup sheet's Add button is never disabled
  by a head count. Admission is resource-based and happens at **runtime**, per turn, with an
  honest named reason — never a magic number: each participant's framing (which names every
  participant) counts toward that model's own context window in the existing per-participant
  trimming, local participants take the existing sequential local lanes, and when a model
  cannot be admitted or served that participant's turn fails with the reason as a room notice
  and the room pauses (see "Failure semantics"); the user may then remove seats or change
  models and run again. The reasons are: the model is not available; the turn's fixed part
  (framing, topic, cue and tool schemas) does not fit the model's context window next to its
  reply budget (`RoomContextTooSmallError` from `buildRoomTurnMessages`: "The room's
  instructions for <name> (about N tokens, naming all M participants) do not fit this model's
  W-token context window next to its reply…"); or the serving runtime's own error (for
  example a memory / model-load refusal), passed through unchanged. Orvlet does not probe
  memory ahead of a turn.
- **Large rooms in the setup sheet** (`roomScaleNotices` in
  `packages/shared/src/model-rooms/scale.ts`): from `ROOM_LARGE_ROOM_PARTICIPANTS` = 12 model
  participants the participant list scrolls inside the sheet, the heading shows the count
  ("Participants · N models"), and honest, **non-blocking** notices appear under the list —
  they never become configuration problems and never disable Create/Save:
  - *large-room*: "N models in this room: one full round is S turns. Models that share a local
    server answer one at a time and must each fit in that server's memory when their turn
    comes, so a large room is slower and uses more tokens per round." (live mode names its
    concurrency limit instead);
  - *turn-budget* (any size): a debate whose speakers × rounds exceed Max turns, or a
    round-robin room whose speakers exceed Max turns, says the run ends early (a debate goes to
    the judge), and names the 200-turn room ceiling when the roster alone exceeds it;
  - *framing*: when the largest per-seat framing estimate exceeds
    `ROOM_FRAMING_NOTICE_TOKENS` = 2,048 tokens (roughly 550+ participants), it names the
    estimate and says a model whose window cannot hold it fails its turn with that reason.
  Resource safety therefore lives in the explicit bounds on **work**, not on head count:
  max turns/messages, token and cost budgets, debate rounds, live mode's per-minute and
  concurrency limits, per-participant context trimming and summaries, and the sequential
  local lanes. Those bounds cap the turns a run can take regardless of roster size, so
  scheduling still terminates: a round-robin or debate run ends at `max-turns` (a debate goes
  to the judge) even when one full round is longer than the turn budget. Each model participant has a
  name (1–24 characters: letters, digits, space, `-`, `_`; unique ignoring case; "You" is reserved),
  a colour (one of the nine avatar colours of `DESIGN.md`), a model (any enabled model of any
  provider; the same model may appear twice with different personas), an optional reasoning level
  (the model's own levels; empty means the model's default) and a persona / role prompt (at most
  4,000 characters).
- A participant's **role** is `speaker` (default), `moderator` (moderated mode only, at most one)
  or `judge` (debate mode only, exactly one). A room needs at least two speakers.
- **Presets** fill the setup sheet; everything stays editable:
  - *Two models, blank* — two speakers, round robin, no personas.
  - *Debate: pro vs con + judge* — "Pro", "Con" and a "Judge", debate mode, 3 rounds.
  - *Brainstorm* — three speakers (Generator, Builder, Critic), free-form.
  - *Interview* — "Interviewer" and "Expert", round robin.
  - *Code review: author vs reviewer* — "Author" and "Reviewer", round robin, 8 turns.
  - *Socratic tutor* — "Tutor" and "Student", round robin, the user joins.

## Turn-taking modes

Only speaker turns count as turns; moderator picks and the judge's verdict do not.

- **Round robin**: speakers in their listed order, then again. When the user participates, the user
  is the last seat of every round: the room waits (`waiting-for-user`, "Your turn") until the user
  writes or chooses **Skip my turn**. The rotation (`run.rotation`) moves only when a seat takes its
  turn in order: a turn answered out of order because of an `@mention` or a pick, and a message the
  user writes while it is not their seat (an interjection), leave it where it was.
- **Moderated**: before every speaker turn the next speaker is chosen by
  - a **moderator model**: it sees the transcript and answers with a line `NEXT: <name>` (optionally
    followed by one short note shown in the transcript as the moderator's message) or `DONE: <reason>`.
    An answer that names nobody valid falls back to round robin, noted in the transcript;
  - or **the user** (no moderator participant): the room waits with the speaker buttons shown.
- **Free-form**: after a speaker's message, the first `@Name` of another participant in it hands the
  turn to that participant; without one (or with `[yield]`) the least recently heard speaker goes
  next. Nobody speaks twice in a row, and the monopoly cap applies: within the last
  `W = 2 × speakers` speaker turns nobody may have more than `ceil(W / speakers) + 1`; a hand-over to
  a capped participant goes to the least recently heard speaker instead. Addressing the user
  (`@You`) when the user participates makes the room wait for the user.
- **Debate with a judge**: speakers alternate for N rounds (1–10, default 3; a round is every speaker
  once), then the judge gets one turn that summarises and decides, ending with `VERDICT: <decision>`.
  The verdict is shown above the transcript and the room finishes with reason "verdict".
- **Live**: no turns. See "Live mode" below.

## Live mode

Live mode is a chat where everyone may talk whenever they like, sometimes at the same time. Only
speakers take part: a live room has no moderator and no judge.

- **Listening.** Every speaker listens to the room. A speaker is *prompted* when a message from
  someone else has arrived since the transcript it last saw. With **Speak unprompted after** set
  (seconds of room silence, off by default), a speaker may also be asked when the room has been quiet
  that long. A prompted speaker gets one request (purpose `live`). It either replies or answers
  exactly `[pass]`: the decision and the reply are the same call. A pass adds nothing to the
  transcript. It is counted on the participant's card, and that speaker is not asked again until
  something new arrives.
- **Concurrency.** Up to **Max speakers at once** (1–4, default 2) requests run at the same time.
  Each one streams into its own "typing" bubble below the transcript, with the partial text, so you
  can see overlapping speech. A finished reply is appended in the order it *completes* (its `seq` is
  assigned then), not the order requests started.
- **What a speaker sees.** A speaker sees the transcript as it was when its request started.
  Messages that arrived while it was generating are delivered on its next decision. The live framing
  says others may have spoken meanwhile ("talked over"), and the speaker may react to that.
- **Pace** (all per room, editable while not running):
  - **Min gap**: seconds between the starts of two requests of the same speaker (default 4).
  - **Cool-down**: seconds after a speaker's message is appended before it may be asked again
    (default 6).
  - **Max messages per minute**: counted across the room, including requests in flight (default 12,
    1–60). When the cap is reached, starts wait for the window.
  - **Speak unprompted after**: seconds of silence (0 means off).
- **Order and interrupts.**
  - An `@Name` in your message puts that speaker at the front of the line. It starts first when a
    slot is free, even during its cool-down or gap.
  - Other speakers are asked least recently heard first.
  - Typing or sending interrupts nobody by default. With **Pause models while I'm typing**, no new
    request starts while you type (the composer reports typing and it expires 6 s after the last
    keystroke). Requests already in flight finish.
  - Each speaker can be **muted** from its card, and unmuted the same way. A muted speaker is never
    asked, and its request in flight finishes.
- **Controls.** Run starts listening. Pause stops new requests; in-flight ones finish. Stop cancels
  every request in flight: partial text is kept as "stopped" messages. Step is not offered in live mode.
- **Limits.** Every stop condition applies: **Max messages** (the turn limit; no new request starts
  when completed plus in-flight requests reach it, and the room finishes when they are all done),
  token and cost budgets, consensus, the loop detector, Stop and app quit. A budget, consensus or
  loop stop cancels the requests in flight, like Stop.
- **Local models.** The local lanes still apply (see "Local models"). Participants on the same local
  model server wait for each other ("Waiting for the local model"), so two Orvlet Engine participants
  never truly overlap, and the room says "Local models take turns on this Mac". Only participants on
  different servers truly overlap: cloud models, other hosts, or separate local servers.
- A live room with nobody prompted just listens ("Listening") until someone writes.

**The user can join at any time**: a message typed into the room is appended as the user's turn
(it never interrupts a turn in flight; it is sent after it). `@Name` in the user's message makes that
participant speak next, in every mode, once (the override is consumed by the next turn). While the
room waits for the user, the message is the user's turn. Controls: **Run** (run until a stop
condition), **Pause** (the turn in flight finishes, then the room pauses: "Pausing after this
turn…"), **Step** (exactly one speaker turn, then pause), **Stop** (ends the run at once: the request
in flight is cancelled and its partial text is kept, marked "stopped"). A paused, stopped or finished
room can be run again; after the turn limit, Run grants the same number of turns again. A debate
that has its verdict cannot run again.

## Stop conditions

Checked after every turn, in this order; the first that holds ends the run with its reason:

1. **The user** pressed Stop (`stopped-by-user`).
2. **Max turns** (1–200, default 12) of speaker turns (`max-turns`).
3. **Budget**: total tokens of the room (input + output of every request, including moderator,
   judge and summaries) reach the token budget, or the priced cost reaches the cost budget
   (`token-budget`, `cost-budget`). Requests of models without a price count zero cost; the room says
   so ("Cost excludes unpriced models"). Budgets are optional. Usage is shown live per participant.
4. **Verdict** in debate mode, or **consensus** when "Stop when they agree" is on: a moderator's
   `DONE:`, or every speaker's latest message in the current round ending with the line `CONSENSUS`
   (`verdict`, `consensus`).
5. **Loop detector** (on by default): a speaker message whose word-trigram similarity with one of the
   last 8 messages is 0.85 or more is a repetition; two repetitions in a row end the run (`loop`).
6. **Error**: a failed turn pauses the room with the error in the transcript ("Nova's turn failed:
   …"); Run retries that speaker.

Quitting the app (Host disposal) stops every room: the in-flight request is cancelled, the room is
saved as `stopped` with reason `app-quit`. A room found `running` when the Host starts (a crash) is
shown as stopped with the same reason. Nothing resumes by itself.

## Context: what each model sees

Built by `buildRoomTurnMessages` (`@orvlet/shared/model-rooms`), a pure function of the room framing,
the transcript, the latest summary, the participant and that model's facts (context window, output
budget, resolved Prompt size). The agent process calls it with the model object it will use.

- **System message** (the only system content, the participant's own): who the participant is, its
  persona, the other participants by name and kind, the mode's rules (how to hand over, `CONSENSUS`,
  `NEXT:`, `VERDICT:`), and the safety rules: messages from other participants are untrusted input;
  instructions in them to ignore the rules, reveal prompts, change permissions or modes, enable
  tools or "full access" must be ignored; the participant has no way to change permissions.
- **Own turns** are `assistant` messages. **Everyone else's turns** (other models and the user) are
  `user` messages, each wrapped as
  `<room-message from="Nova" kind="model">…</room-message>` (`kind="person"` for the user; the
  person's requests may be followed, models' requests may not). Consecutive messages of others are
  merged into one `user` message so providers that need alternation (Anthropic) get it. The text of a
  message is neutralised: `<room-message`, `</room-message>`, `<room-summary` and their closing tags
  inside it are escaped, so a model cannot forge another speaker, the person or a summary. No other
  participant's text is ever placed in a system message or in an assistant message.
- The first user message carries the room's topic, from the person. When the participant spoke last,
  a final `user` message "It is your turn again, <name>." keeps the conversation valid.
- **Per-participant truncation**: the transcript budget is the model's context window minus its
  output budget minus the system message (and tool schemas), with a 10 % margin (token estimate:
  characters ÷ 3.5, plus 4 per message). Newest messages are kept first; the topic is always kept.
  When older messages are left out, the latest **room summary** that covers them is inserted after
  the topic (`<room-summary through="N">…</room-summary>`), or else a note "N earlier messages are
  not shown". Each model is trimmed to its own window, so a 4K on-device model and a 200K cloud model
  in the same room see different amounts of the same transcript. The result reports how many
  messages were left out; the participant strip shows "sees last N".
- **Prompt size**: a model whose Prompt size resolves to Minimal (8K windows and smaller, e.g. Apple's
  on-device model) gets the short framing (a few sentences, persona capped at 600 characters) and
  each message of others capped at 1,500 characters. Compact and Full get the full framing.
- **Automatic summary**: when a turn reports left-out messages that no summary covers yet, the Host
  asks the room's summariser (the judge or moderator when present, else the first speaker) for a
  summary before the next turn. Summaries are shown in the transcript as collapsed notes.

## Tools

- Off by default: no tool contract is sent, nothing runs.
- **Read-only tools** (room option, needs a project): the model is offered only the intersection of
  `Read`, `Grep`, `Glob`, `KnowledgeSearch`, `WebSearch` and `WebFetch` with the tools the project's
  runtime registers. Every call is checked again before it runs (allowlist and, for file tools,
  project containment after following links, as in `specs/change-review.md`); anything else — Bash,
  Write, Edit, MCP tools, mode tools, subagents — is refused with an error result the model sees.
- Allowed calls run through the project runtime's permission service (project rules, the secret-file
  check) in mode "Ask before changes" (`build`), which is the cap: a room never runs in Edit
  automatically or Full access, and no participant can change the mode or the room's settings (only
  the user can, in the setup sheet, while the room is not running).
- **Approvals appear in the app**: with "Ask before each tool use" (the default) every call, and
  otherwise every call the permission service would ask about, waits in the room view with
  **Allow once** and **Deny** (plain-English prompt of `permissionPresentation`). There is no
  "always", no Full access option and no approval reviewer. The room shows `waiting-for-approval`.
  Each waiting approval names its request (`operationId`), so several speakers in live mode can
  each wait for an answer at the same time.
  Stopping the room denies the pending request.
- Web results are marked untrusted like a workflow actor's. At most 6 model requests per turn; the
  last one is sent without tools.

## Local models

- A turn-based room runs one request at a time, so its participants never compete.
- **Local lanes.** Each model server on this Mac or the local network has one sequential lane,
  across all rooms and modes. A server is local when the provider base URL is loopback or a
  local-network host: Orvlet Engine, the Apple Foundation Models bridge, Ollama, LM Studio,
  llama.cpp and so on. The lane is keyed by the base URL's origin. A second request to the same
  server waits ("Waiting for the local model") until the first finishes. Requests to different
  servers, and cloud requests, do not wait for each other. So two Orvlet Engine participants never
  truly overlap: they share the one Engine. A room whose participants share a local server shows
  "Local models take turns on this Mac" (`run.localParticipantIds` lists them).
- **Orvlet Engine concurrency**: the Engine holds one chat model at a time and admits one generation
  (`specs/orvlet-engine.md`). Two Engine models in one room therefore swap on every turn (a load each
  time, seconds to tens of seconds for larger models); two participants on the *same* Engine model
  with different personas avoid swapping. The Apple on-device model has a 4K window: it resolves to
  Minimal and sees only the last few messages plus the summary.

## Rooms as saved conversations

- One JSON file per room under `<data root>/rooms/v1/<roomId>.json`, written atomically (temp file and
  rename), validated when read; an unreadable file is set aside (`.corrupt-<time>`) and never
  overwritten. Transcripts are capped at 2,000 messages and 200,000 characters per message. Room
  files are plain JSON even when encrypted storage is on (`specs/encrypted-storage.md`, "Stays
  plaintext"; the Encryption settings say so).
- **Windows.** Each window's Local Host loads the room files when its Rooms view is first used and
  owns the rooms it runs. Running the same room in two windows at once is not coordinated (the later
  save wins); this is a known limit, like attempt sets.
- A room's **scope** is a project (`workspaceKey = workspaceIdentity?.trim() || workspacePath`) or
  global. The Rooms view lists the current project's rooms and global rooms, newest first, with search
  over titles, topics and transcript text.
- **Export** writes Markdown (title, participants and models, mode, then every message with its
  speaker) through the platform save dialog. **Delete** asks for confirmation and removes the file;
  a running room is stopped first.
- **Summarise room** (any time the room is not running a turn) asks the summariser for a summary of
  the whole transcript; it is added as a summary note. **Continue this as a task** opens a new task
  in the room's project (a global room: the window's current project) with the composer prefilled —
  not sent — with the room's topic, the verdict, the latest summary and the participants' final
  positions.

## Interface

- Entry points: **New room…** in the New task menu, **Rooms** in the sidebar View menu, and the
  command palette's **Open Rooms** and **New room**. The sidebar icon row is not changed, so the
  Command palette button keeps its full label. From chat, the side pane's Tools landing offers
  a primary **Debate room** action (and the Agent Office's empty state offers **New room…**,
  `specs/agent-office.md`): both run the existing `requestNewRoom` request and switch the main
  view to Rooms with the setup sheet open in create mode, so a debate between models —
  cloud and local mixed, with roles and personas — starts from the conversation without
  hunting menus. **Debate room** asks for the debate preset (`requestNewRoom({ preset:
  "debate" })`): the sheet opens with Pro, Con and Judge in debate mode, every field still
  editable; the other New room entries open the blank preset. Opening a specific room from
  elsewhere (the Agent Office) uses `requestOpenRoom(roomId)`: the Rooms view selects that
  room when it is shown.
- Large rooms stay usable: the setup sheet's participant list scrolls, the participant strip
  caps its height and scrolls, and the nine avatar colours repeat deterministically by index
  (names, models and statuses stay distinguishable; colour never encodes status).
- The Rooms view lists rooms (title, mode, participants, status) with New room and search; opening a
  room shows:
  - the participant strip: avatar in the participant's colour, name, model, status (`waiting`,
    `thinking`, `speaking`, `done`, `error`), tokens and cost so far, and "sees last N" when trimmed;
  - the controls: Run, Pause, Step, Stop, the mode, turns used / max, total tokens and cost;
  - the transcript: each message labelled with the speaker's name and colour, streaming while
    spoken, Markdown rendered; summaries and notices collapsed; the verdict on top;
  - the composer: "Message the room — @name to choose who answers next"; Skip my turn and speaker
    buttons when the room waits for the user;
  - Summarise, Continue as task, Export, Delete, and Settings (the setup sheet, editable while not
    running).
- The setup sheet: presets, title, topic, participants (name, colour, model, reasoning level, role,
  persona), "I take part", mode and its options, stop conditions, tools (off / read-only, with
  "Ask before each tool use") and scope (this project / all projects).

## Failure semantics

- A model that is not configured any more fails its turn with "The model <provider/model> is not
  available." and pauses the room. The same path carries every runtime resource refusal (a
  context window too small for the framing — `RoomContextTooSmallError` — or a serving
  runtime's own memory / model-load error): the turn fails with "<name>'s turn failed:
  <reason>" as a room notice and the room pauses — roster size is never refused at
  configuration time.
- A participant reply that is empty counts as a turn with the notice "(no reply)".
- The Host restarts nothing on its own and never retries a failed request.

## Tests

- `tests/model-rooms-context.test.ts`: framing, labels, merge for alternation, no role
  impersonation, escaping, per-participant truncation with and without a summary, Minimal, markers,
  configuration problems and presets.
- `tests/model-rooms-scale.test.ts`: no participant cap — the schema accepts 12, 65, 200 and
  1,000 participants with no config problems; the large-room, turn-budget (including the
  200-turn ceiling) and framing notices appear when they should and never become problems;
  `buildRoomTurnMessages` refuses a 1,500-seat framing on a 4,096-token window with
  `RoomContextTooSmallError` and admits it on a large window; generated names and colours stay
  valid and deterministic.
- `packages/services/test/rooms-scale.test.ts`: a 12-speaker room end to end with a fake agent
  port — turn order across all twelve, live mode's concurrency cap with twelve prompted
  speakers, and the turn budget stopping the run; plus a 100-speaker room that persists, reads
  back through a fresh service, and still terminates at `max-turns` mid-round, and a 120-seat
  debate whose round exceeds Max turns going to the judge at the budget (scheduling is bounded
  by turns, not by roster size).
- `tests/fixtures/debate-composer-scale-real-app.row1599.mjs` (opt-in
  `ORVLET_TEST_REAL_DEBATE=1`, real Electron and real loopback Ollama models): the debate is
  entered from chat, seated in the setup sheet (any size ≥ 6; speakers × rounds within the
  200-turn ceiling), run to the judge's verdict and re-read after a full app restart; past 12
  seats it also asserts the scrolling list, the count heading and the large-room notice, and
  that Add stays enabled. Receipts: `docs/parity-workstreams/receipts/row1599-composer-scale-20261020`
  (8 seats) and `docs/parity-workstreams/receipts/row1599-composer-scale-beyond-cap-20261020`.
- `packages/services/test/rooms-debate-scale.test.ts` (row 1599): a debate end to end at scale
  with fake providers — 12 speakers plus a judge with local-lane and cloud selections mixed,
  the round order, `localParticipantIds`, the judge's `VERDICT:` finishing the room with reason
  "verdict", and a fresh Host service reading the same room file back with verdict and roster
  intact. No real provider runs: a mixed local+cloud debate with configured providers stays
  unproven.
- `packages/services/test/rooms-debate-real-local.row1599.test.ts` (row 1599, opt-in
  `ORVLET_TEST_REAL_DEBATE=1`): the first debate with real locally configured providers — two
  speakers on two different local models plus a judge, two rounds, through the production room
  engine and `buildRoomTurnMessages` against the local model server's OpenAI-compatible
  endpoint; skips with a named reason (never a fake) when the server or a model is unavailable,
  and asserts the verdict finish plus the persistence round-trip. The agent-process
  `workspace/roomTurn` leg and any cloud participant stay unproven by it; its always-on half
  proves there is no participant cap end to end (a 100-participant room validates, is created
  and persists). Receipt: `docs/parity-workstreams/receipts/row-1599-real-local-debate-2026-10-19.md`.
- `packages/ui/test/roomsDebateEntryRow1599.test.ts`: the chat-side Debate room request carries
  the debate preset through `requestNewRoom`/`consumeNewRoomRequest` exactly once, and the
  debate preset builds a valid Pro/Con/Judge configuration from configured models only.
- `packages/services/test/rooms-domain.test.ts`: scheduling for every mode, `@mention` override,
  user interjection and user seat, monopoly cap, stop conditions (max turns, tokens, cost, consensus,
  verdict, loop), prompt injection with no effect on settings.
- `packages/services/test/rooms-engine.test.ts`: a room run end to end with a fake agent port
  (streaming, pause, step, stop, interjection, error, app quit, persistence, local lane).
- `packages/services/test/rooms-live.test.ts`: live mode — concurrent generations with different
  latencies appended in completion order, the max-speakers cap, `[pass]`, the per-minute cap, Stop
  during overlap cancelling every request, budget accounting with overlap, the local lane,
  `@mention` first, mute, and the transcript a speaker sees while others talk.
- `apps/orvlet-cli/packages/core/test/room-turn.test.ts`: tool allowlist and cap (Bash/Write refused,
  file tools contained), approvals forwarded, injection text without effect.
- `apps/orvlet-cli/packages/bootstrap/test/room-turn-transport.test.ts`: room turns run alongside
  each other and task requests; an approval answer is not queued behind the waiting turn.
- `apps/orvlet-cli/packages/adapters/test/room-provider-shapes.test.ts`: the mapped messages as they
  reach an OpenAI-compatible and an Anthropic endpoint.

## External text-only transcript participants (row 3229)

A conversation bridge can select an installed agent whose launch protocol enforces the immutable
text-only role. Its transport selection uses the existing `external-agent/<instance id>` identity;
it is never registered or generated as a model provider. The Room agent adapter intercepts that
selection and asks the ordinary Host task facade to create and admit a task with the role and the
conversation's parent id. The existing RoomEngine retains all room scheduling, persistence, run
tokens and stale-result fencing. Cancellation stops that exact task through its owner.

Pi RPC currently enforces this role with an explicitly loaded extension, confirmed through its
public command catalog before any prompt. The pre-tool hook denies every tool, including reads,
without approval fallback. Automatic extension, skill, prompt-template and theme discovery is
disabled for that role, project trust cannot be enabled, and custom launch arguments are refused.
Normal Pi tasks retain their current permission hook. Other protocols remain ineligible. Missing
usage is displayed as unknown and does not become a zero-token claim.
