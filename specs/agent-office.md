# Agent Office: a live pixel office of the real agents

## Goal

The **Agent Office** is a side-pane tab that draws a top-down, 16-bit console-RPG style pixel
scene whose occupants are the real AI agents of the open task and workspace. The scene is an
orbital space station deck in a late-1960s retro-futurist mood that follows Orvlet's visual theme
(`DESIGN.md`, `specs/public-website-and-open-source.md`: Void Black, Station White, Orbital
Silver, and one signal red kept for "needs you"). Each occupant walks to the station that matches
what it is really doing: the terminal console bank, the comms kiosk, the data archive for reading
and research, the engineering bench for edits and tools, or the airlock bench when it needs the
user. It shows a short real status in a bordered station-white / void-black terminal window and
wears a small emote. The office is a projection: it invents no agents, no activity and no
dialogue.

**Original art; no film references.** All art is original Orvlet art generated in code (tile
map, sprites, bitmap font, windows). No third-party game, font, sprite or extension asset is used,
and no trademarked character appears (owner direction 2026-10-20). The station evokes an era and a
mood only, using generic space-age elements: white modular panels and curved bulkheads, porthole
windows with stars and a distant planet and moon, ring-corridor floor plates, padded white
seating, mid-century console banks with indicator lights, hydroponics planters, crew in generic
jumpsuits. The scene does not reproduce anything recognizable from any film, novel or franchise.
That rules out any camera-eye computer lens, black slab, named ship, specific spacecraft or
station design (wheel stations, pod bays, EVA pods), costumes, logos, typography, quotes and
character names. No such names appear in UI text or code identifiers. Red never appears as a
round lens; it marks only the airlock's "needs you" light, the `!` emote and alert text.

Related: `specs/side-pane-layout.md` (tab owner), `specs/background-tasks.md` (the task's
background work), `specs/model-rooms.md` (rooms and their participants),
`specs/workbench-discovery-ui.md` (the Tools surface that offers the tab).

## Data owners and boundary (verified in source)

There is no unified live agent feed in the renderer. The office joins the two authoritative
feeds that already reach the renderer, and nothing else:

1. **The open task's conversation projection** (the runtime owns it; the pane reads it through
   a session lease on the tab's `rootSessionId`, exactly like the Background tasks pane):
   `snapshot.subagents.running` (`RunningSubagentSummary`: child session, type, title,
   summary, `running`/`waiting`/`blocked`), `snapshot.backgroundWorks` (`subagent` and
   `workflow` works with `running`/`resultPending`/`failed`/`cancelled`, `blocked`, tokens),
   and `snapshot.workflowRuns.runs` (per-agent nodes via the existing `workflowDetail`
   projection: name, status, model, last tool). A subagent's model and tokens come from its
   own session through the existing `AgentUsageProbe` leases. Commands and monitors are not
   people and never become occupants.
2. **Rooms of this workspace** (the window's Local Host owns every room, `IRoomService`):
   `useRoomList` for the workspace (`workspaceIdentity?.trim() || workspacePath`), then each
   listed room's snapshot through `getRoom` + `onDidChangeRoom`. Only rooms with a live run
   (`running`, `waiting-for-user`, `waiting-for-approval`, `paused`) seat occupants; a saved
   room that is `ready`, `stopped` or `finished` seats nobody, so old rooms never resurrect
   fake staff. Rooms are unavailable for a remote workspace (the service is absent there);
   the office then shows the task's agents only and says rooms need a local project.

The office tab is task-scoped like Background tasks: one tab per task
(`agent-office:<workspaceKey>:<rootSessionId>`), visible only for its own task and workspace.
`useAppPanels` stays the sole owner of the tab; the pane owns no task, room or agent state.
The pure projection (`packages/ui/src/app-shell/agentOfficeModel.ts`) maps the two feeds to
occupants; it keeps no state and starts no work. Opening the office never starts a model, a
room, a process or a network request beyond the room list/snapshot reads above.

## Occupants and zones

Every occupant carries: a stable key, source (`subagent`, `workflow`, `room`), display name
(real title/participant name), role line (subagent type, workflow agent name, room role),
model display name when known, locality, status text, zone and a click target.

- **Local vs cloud is shown only when an owner proves it.** For room participants the Host's
  `run.localParticipantIds` is authoritative: listed means "Local", a present list without
  the participant means "Cloud", an absent list means no badge. The conversation projection
  carries only a model id for subagents and workflow agents, which cannot prove locality in
  the renderer, so those occupants show the model name with no Local/Cloud badge.
- **Zones** (pose/place follow the real status; a zone change is the only movement):
  - `working` — at a desk, typing: subagent `running`; workflow agent `running`; room
    participant `thinking`/`speaking` or typing in live mode. A work with `blocked: true`
    is never working.
  - `waiting` — at the airlock bench: subagent `waiting`; room participant with a pending
    approval, or any participant while the room is `waiting-for-user`/`waiting-for-approval`
    and the participant is not working; room participant `queued` (waiting for the local
    model).
  - `blocked` — stalled at a desk with a warning marker: subagent `blocked` or a work with
    `blocked: true`; failed work; workflow agent `failed`; room participant `error`.
  - `idle` — in the mess/lounge: workflow agent `waiting`; room participant `waiting`/`muted`
    in a live-run room; a participant of a `paused` room who is not done or in error.
  - `done` — by the mission board: work `resultPending` (finished, result waiting) or
    `cancelled` (labelled "Stopped"); workflow agent `completed`/`stopped`; room
    participant `done`.
- **Pending approvals win.** An approval a subagent raised (a `pendingInteractions` entry whose
  payload origin names the child session) seats that agent in `waiting` with "Waiting to use
  <tool>", whatever its running or background-work state says: a work cannot be done while
  its agent asks the user.
- **Stations** (`agentOfficeStation`, pure, real data only; the code ids stay `bench`, `lounge`,
  `board`, `roundtable`, `terminal`, `kiosk`, `library`, `workshop`, `desk`): `waiting` → airlock
  bench (`bench`); `idle` → mess/lounge (room participants stay at the round table); `done` →
  mission board (`board`); room participants working → briefing round table; otherwise by the
  real tool name (workflow agent's last tool, the pending tool): shell/Bash → terminal console
  bank, web fetch/search/browser → comms kiosk, Read/Grep/Glob/search → data archive
  (`library`), Write/Edit/patch/MCP tools → engineering bench (`workshop`); an `Explore` or
  research subagent → data archive; anything else → a crew workstation (`desk`). Free text is never parsed
  into an activity. A blocked agent stalls at the station it was working at.
- **Emotes:** `...` working, `!` needs the user, `?` blocked, `Zzz` idle, none when done.
- **Meters only from real data:** tokens are shown when the agent's owner reports them (child
  session usage, room participant input+output tokens) as a number — no bar, because no limit
  is known. A bar appears only for a real limit with real usage: a room's turn budget
  (`turnCount` of `turnBudget`). No HP/MP-style bar is drawn without both values.
- **Status windows** show short real status only: a running subagent's `summary` (else its
  title), a workflow agent's last tool, a room participant's status label or the pending
  approval's tool name ("Waiting to use Read!"). No window ever invents speech or reasoning.
- **Dedupe:** a running subagent entry wins over a background work for the same child
  session; a finished work for a child that is running again is dropped (same rule as the
  Background tasks model).
- **Cap:** at most 24 occupants are seated (working/waiting/blocked first, then idle, then
  done; newest first within a zone). The roster always lists everyone and states how many
  are not seated ("+N more in the roster"). The cap is a rendering bound, never hidden:
  nobody is silently dropped from the roster.

## Interface

- **Entry points (chat-side, not buried):** the side pane add menu's **Agent Office** item
  and the Tools landing's primary **Agent Office** action (a direct grid button, not "More
  tools"). Both open (or focus) the task's office tab like Files/Changes/Terminal. The
  Tools landing also gains a primary **Debate room** action that opens the Rooms view with
  the setup sheet in create mode (the existing `requestNewRoom` path), so a multi-model
  debate can be started from chat without hunting menus. The office's empty state offers
  the same **New room…** action.
- **Scene:** one `<canvas>` (`AgentOfficeScene.tsx`) drawing a 20x14 map of 16 px tiles
  (`agentOfficeMap.ts`), an orbital station deck in the three-quarter (oblique top-down) view
  of 16-bit console RPGs (owner direction 2026-10-20). The back wall shows its front face, two
  tiles high, with its portholes at the top of the scene, and the deck is cut away at the hull so
  a starfield shows above and below. Furniture is drawn with a top face, a visible front face and
  some height, and it casts a contact shadow. Tall props (monitors, console screens, cabinets,
  the mission board, the tool board) rise into the tile above. Props are pre-rendered per map row
  and drawn in y-order with the sprites by their feet line, so a tall prop hides whoever stands
  behind it. At equal depth the prop goes first, so a sprite on a bench or seat sits on it. The deck has a data archive of tape and cartridge cabinets
  with a reading table; comms kiosks; an airlock hatch with a signal-red "!" light over a
  padded airlock bench (approvals); white porthole windows onto the stars, a distant planet and a
  moon (the observation deck); two rows of crew workstations; a console bank of terminals with
  indicator lights; the briefing round table on a ring platform (rooms); the engineering bench
  with tools and a circuit board; padded white lounge seating (mess and lounge); the mission
  board for finished work; wall instrument panels; a hydroponics strip; and the deck hatch
  where crew come in. The two cross corridors use ring-corridor floor plates with guide lights.
  The world is 320x224 art pixels rendered at an integer multiple of the device pixel size and
  scaled with `image-rendering: pixelated`, so every art pixel stays a crisp square. Art
  (`agentOfficePixelArt.ts`) uses a limited palette built on the brand anchors. Under the light
  app theme it uses a day set: bright station lighting, white panels, silver seams. Under the
  dark theme it uses a night-cycle set: every colour is mixed towards deep blue-black while
  screens, indicator lights, stars and guide lights keep glowing, and the stars gain a soft
  glow. Occupants are 16x16 three-quarter-view crew sprites (head and
  front of the body visible) in generic jumpsuits with a white collar and silver belt, with four
  facing directions, a three-frame walk cycle and a ground shadow. The jumpsuit colour cycles the nine avatar colours of `DESIGN.md` by
  stable index and never encodes status (station, emote and text do). Up to five JRPG-style
  terminal windows show name and status: Station White with Void Black type by day, Void
  Black with Station White type at night, a silver rule, alert text in signal red, and an
  original 5x5 uppercase bitmap font. The hovered or focused occupant comes first, then those
  that need the user, then workers. A window that would overlap a higher-priority one is skipped
  (its text stays in the crew panel). The canvas is `aria-hidden`. Each seated occupant is a
  transparent, keyboard-focusable button over its sprite, with the name, role and status as its
  accessible name and the same click-through as the crew panel.
- **Motion:** a sprite walks (6 tiles/s, 4-direction tile path) only when its seat changes
  because its real state changed; a newcomer walks in from the door, except on the first
  layout. Working sprites bob at their station and emotes cycle. Motion is disabled under
  `prefers-reduced-motion: reduce`, under Orvlet's `data-reduce-motion="reduce"` and while the
  pane is not the visible selected tab (`visible` prop): sprites then stand at their seats in a
  static pose, the canvas is redrawn only when state changes and no animation frame is
  requested. With motion on, one `requestAnimationFrame` loop redraws every frame only while
  someone walks and at the sprite frame rate (~7 fps) otherwise. No timer invents movement.
- **Zoom:** `−`/`+` buttons cycle scene scale 0.75×/1×/1.25×/1.5×. Zoom is session-only
  view state of the pane (no new persistence owner); the tab's region/dock placement keeps
  using the existing per-window side-pane layout preference like every other tab kind.
- **Crew panel (always present, accessible):** below the scene, a JRPG menu-style terminal
  window in the same station-white / void-black frame (`agent-office-party`, heading "Crew") listing every occupant with name, role, model + locality badge,
  tokens when reported, the room turn-budget bar when real, status text and zone label. It is the screen-reader
  and keyboard path: every roster row and every seated character is a button with the same
  click-through. Below ~340 px pane width the scene is replaced by the roster alone
  (container query), with the same live state; a "List"/"Office" toggle also lets the user
  force the list at any width. "Office" only clears that choice (back to automatic), so it
  never keeps the scene in a pane below ~340 px; there it is disabled with the reason as its
  title. Reduced motion does not force the list; it only stops motion.
- **Click-through (existing navigation only):** a subagent opens its existing
  subagent-session tab; a workflow agent opens its workflow-run tab (its actor session tab
  when the run named a session and that opener is wired, else the run); a room participant
  switches the main view to Rooms with that room selected (`requestOpenRoom`). Occupants
  whose target no longer exists keep their honest status; the click is then a no-op with
  the reason in the title, never a fake success.
- **Empty state:** when neither feed has anyone, the office furniture renders empty with
  "No agents are working in this task yet." plus the real ways to start work: **New room…**
  (models debating each other) and a note that agents the chat starts (subagents, workflows)
  appear here automatically. There are no demo occupants.
- **Header counts:** "N working · N waiting · N done" derived from the same projection;
  loading (first snapshot/list not yet read) is shown as loading, never as an empty office.

## Failure semantics

- A missing room service (remote workspace, no local Host) removes only the room feed; the
  pane says "Rooms need a local project" in the roster footer and keeps the task's agents.
- A room deleted while seated disappears on the next list/snapshot event; a stale snapshot
  (`updatedAt` older than the held one) never moves an occupant backwards.
- The projection is pure and total: unknown statuses map to `idle` with their raw label
  kept out of the UI (a generic "Waiting" is shown), never to `working`.

## Tests

- `packages/ui/test/agentOfficeScene.test.ts`: stations from zone/tool/subagent type only,
  emotes, pending approvals winning over running and finished work, tokens and the room
  turn-budget bar only from real data, a closed 20x14 map whose station seats are distinct,
  walkable and reachable from the door by 4-direction paths, distinct seat assignment with
  spill-over, walk pacing, 16x16 sprites in four directions and three frames, the 5x5 font
  and text fitting, day/night palettes (stars, screens and the signal keep glowing), the
  three-quarter depth order of prop rows, and a scan of the office source for film, novel or
  franchise names (original art only). `agentOfficeSceneRender.test.tsx`: the canvas is
  `aria-hidden`, seated occupants are labelled buttons carrying their station, click-through
  uses the real occupant and motion off requests no animation frame.
- `packages/ui/test/agentOfficeModel.test.ts`: zone mapping for every subagent/workflow/room
  status (including `blocked` flags and pending approvals), running-wins dedupe, local/cloud
  labelling (listed / not listed / list absent / subagent unknown), bubble text sources,
  seating cap + overflow count, empty input → empty office, view selection (list forced /
  narrow width / scene default) and reduced-motion motion gating.
- Rooms scale tests live with the rooms change (`specs/model-rooms.md`, "Participants"):
  schema accepts more than six, scheduler/live behaviour with 12 speakers.
- Real-app acceptance (`tests/fixtures/agent-office-real-app.mjs`; isolated profile,
  loopback model, `lane.sh app`, `ORVLET_OFFICE_THEME=light|dark`): honest empty office;
  real working/done subagents and a workflow agent with matching roster and click-through;
  the List toggle; a background agent whose tool approval is left pending seats in the
  waiting zone and one whose model request is refused (HTTP 400) seats in the blocked zone;
  a debate room created from the Tools landing and run against the loopback model (its
  requests held, so the run stays live) seats its participants in the task's office from the
  Host's room snapshot, and clicking a room occupant opens Rooms on that room; with a working
  agent seated, emulated `prefers-reduced-motion: reduce` (CDP `Emulation.setEmulatedMedia`) and
  then Orvlet's own Reduce motion = On (`data-reduce-motion="reduce"`, emulation cleared) each
  stop the office loop (no `requestAnimationFrame` call, no canvas draw and unchanged pixels for
  ~1 s), answering the pending approval redraws the static pose without an animation frame,
  and clearing the preference resumes motion; selecting another side-pane tab stops the loop
  while a new agent runs, and selecting the office again resumes motion and seats that agent
  from the current state; a narrow
  window shows the roster alone with the same occupants. Screenshots and `receipt-<theme>.json`
  land in `ORVLET_TEST_OUT_DIR`.

## SNES-era art pass (row 1600, owner request 2026-10-31)

The station artwork was restyled toward a 16-bit console look. All of it is original art drawn in code; no third-party sprite, tile, font or asset is used and nothing traces an existing game.

- **Crisp grid:** the canvas is an integer multiple of the 320x224 world and is scaled with `image-rendering: pixelated`, so every art pixel is a square (unchanged). The zoom control still scales the CSS width (0.75–1.5); at a non-integer zoom the browser's nearest-neighbour sampling can make some art pixels one device pixel wider than others.
- **Limited sprite palette:** a crew sprite uses at most twelve colours: outline, hair and a hair highlight, skin and a skin shade, suit with a highlight and a shade, collar, belt and boot (`SPRITE_TEMPLATES` keys; the row test checks the count).
- **Chunky animation:** walking is a four-pose cycle (step, pass, step on the other foot, pass) with the body rising a pixel on the passing pose; idle and working poses are unchanged. Reduced motion still draws one static pose and requests no animation frame; a hidden tab still stops the loop.
- **Dithered gradients:** the window sky shades from space black to a deep blue glow, and the deck floor darkens towards the near hull, both with a 4x4 ordered (Bayer) dither (`ditherFill`) of flat colours, never blended colours.
- **Soft shadows:** props and sprites cast a darker core with a dithered fringe.
- Unchanged: the waiting and blocked zones, the nine-seat debate room, the narrow-pane roster collapse, and the light and night palettes (the new `spaceGlow` and `shadowCore` entries have night values).

Verification: `packages/ui/test/agentOfficeScene.test.ts` (palette size, Bayer table); the real-app fixture `tests/fixtures/agent-office-real-app.mjs` before and after, screenshots in `docs/parity-workstreams/receipts/p1-ui-20261030/row1600-snes/`. The art awaits owner sign-off.

## Late 16-bit polish (row 1600, owner request 2026-10-31)

A second art pass for late-era 16-bit richness; original art drawn in code (`agentOfficePolish.ts`, `agentOfficePixelArt.ts`, `agentOfficeStationMap.ts`).

- **Per-role outfits:** each crew member wears one of five outfits chosen from the real role text (debug/test/build: hard hat; research/plan: visor; review/verify: glasses; code/implement: headset; explore/search: cap) or, when the role names none, a stable pick from its key.
- **Poses and idle details:** working occupants type (hands, or elbows from behind, alternate on the keys); waiting ones think (hand at the chin); finished ones celebrate (arms up, a hop, a twinkle); blocked ones sweat; a down-facing sprite blinks about once in twenty frames. Poses come only from the real zone, never invented.
- **Ambient motion:** monitor scan lines and a blinking cursor on workstations, flickering console screens with lights that take turns, a blinking panel lamp, and steam over a mug on the reading table.
- **Textured, lit deck:** floor plates get deterministic speckles, the back wall gets a dithered texture, a trim line and a wall lamp every fifth panel, and dithered light pools sit under workstations, consoles, planters, wall lamps and the briefing ring.
- **Reduced motion:** with reduced motion the scene draws one static pose: no walk, no blink, no flicker, no steam, no light changes, and it requests no animation frame (unchanged loop rules). A hidden tab still stops and resumes the loop.
- Unchanged: waiting and blocked zones, the nine-seat debate room, narrow-pane collapse, the roster, and the light and night palettes.

Verification: unit tests in `packages/ui/test/agentOfficeScene.test.ts`; the real-app fixture `tests/fixtures/agent-office-real-app.mjs` before (first pass) and after, screenshots under `docs/parity-workstreams/receipts/p1-ui-20261030/row1600-snes/`. Art awaits owner sign-off.
