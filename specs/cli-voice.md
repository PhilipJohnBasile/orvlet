# Voice input in the terminal CLI

## Goal

Speak a prompt, or a steering message while a turn runs, in the `orvlet` terminal UI. Speech is
recognized on this Mac by the same native voice helper and on-device recognizer as the desktop
(`specs/voice-input.md`); audio and transcripts never leave the Mac and there is no network
recognizer. Voice is off until the user turns it on, and the microphone is used only after the
user's explicit consent.

## Helper

- The CLI speaks the helper wire protocol version 5 through the shared client
  (`@orvlet/shared/node/voice-helper-client`, the same code the desktop's Main uses).
- Which helper: `ORVLET_VOICE_HELPER` when it is an absolute path to an executable file; otherwise
  the helper inside an installed Orvlet app (`/Applications/Orvlet.app/Contents/Resources/voice/orvlet-voice`,
  then `~/Applications/…`). Without one, `/voice` says "Voice input needs the Orvlet app's voice
  helper (install Orvlet, or set ORVLET_VOICE_HELPER)." and does nothing else. Nothing is downloaded.
- The helper runs only while a dictation or a status/permission request runs, and is stopped when it
  ends (stdin closed and the process killed), so the microphone is released at once.
- Language: `system` (the Mac's current locale); punctuation on.

## Transcription engine

The CLI uses the transcription engine chosen in Orvlet's Settings → Voice: the desktop settings file
`{home}/.orvlet/v2/setting.json` (`home` = `$ORVLET_DESKTOP_HOME_DIR`, else `$HOME`, the same file
`orvlet engine up` reads), read again at every `/voice`.

- **Local Whisper with Silero VAD (Orvlet Engine)** (`voiceDictationEngine: "localWhisper"` with both
  `voiceWhisperModelPath` and `voiceSileroVadModelPath`, `specs/voice-silero-whisper-v153-row1124.md`):
  the helper only records (`start` with `mode: "conversation"`, `recognize: false`, `stream: true`),
  and its 16 kHz PCM goes to the `/v1/realtime` route of a private Orvlet Engine process through the
  connector the desktop uses (`@orvlet/shared/node/engine-realtime-transcription`). The engine's
  Silero VAD finds each utterance and its Whisper checkpoint transcribes it; the status line shows
  Whisper's partial text. The dictation ends 2.5 seconds after the last utterance was transcribed
  (an utterance still being spoken keeps it open), after 60 seconds (an utterance being spoken is
  finished first), or when newly sent input cancels it. The text is the transcribed utterances joined
  with spaces. Only microphone access is needed (no Speech Recognition access); the model folders are
  read in place and nothing is downloaded.
- `localWhisper` without both folders: `/voice` answers "Choose a Whisper checkpoint folder and a
  Silero VAD model in Orvlet's Settings → Voice, or choose another transcription engine." and starts
  nothing.
- Any other choice (or no settings file): the helper's on-device Apple recognizer, as described below.

**Private engine.** The executable is `$ORVLET_ENGINE_EXECUTABLE`, else the installed app's
(`/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine`, then the same under
`~/Applications`), the order `orvlet engine up` uses; without one, `/voice` answers "Local Whisper
needs the Orvlet Engine: install Orvlet, or set ORVLET_ENGINE_EXECUTABLE." and
`ORVLET_DISABLE_ORVLET_ENGINE` refuses it the same way. The CLI starts it on the first local Whisper
dictation, in its own process group behind the parent-death watchdog, sends `hello` with a random
token (kept only in the CLI's memory, never in argv, the environment or a file) and the engine
options `orvlet engine up` builds, and accepts `ready` only from the process it started within 20 s.
The engine listens only on 127.0.0.1. It stays up for 3 minutes after a dictation, so the Whisper
model stays loaded, and is then ended (stdin closed, SIGTERM, SIGKILL); it also ends when the CLI
exits. A running `orvlet engine up` daemon is not used: only an attached app receives its token.

## Commands (TUI)

| Command | Effect |
| --- | --- |
| `/voice on` | Turns voice input on (`~/.orvlet/cli/voice.json` `{ "version": 1, "enabled": true }`, mode 0600). Nothing is recorded. |
| `/voice off` | Turns it off. |
| `/voice allow` | Asks macOS for microphone access and, on macOS 14–25 when needed, Speech Recognition access (the helper's `requestPermission`). This is the only command that can show either macOS prompt, and only when voice is on. |
| `/voice` | Dictates one utterance into the draft: the text replaces the command in the composer, to edit and send with Enter. |
| `/voice send` | Dictates and sends the text as if typed: a prompt when idle, a steering message while a turn runs (the same path as typed input). |

- When voice is off, every command but `/voice on` answers "Voice input is off. Turn it on with
  /voice on." When the microphone permission is not `granted`, dictation answers "Microphone access
  is needed. Run /voice allow, or allow <app> in System Settings → Privacy & Security →
  Microphone." and never starts the helper's audio (the helper refuses too). On macOS 14–25, the
  `sfSpeech` recognizer also requires Speech Recognition permission. When it is not `granted`,
  dictation identifies that permission and does not start; `/voice allow` requests it after
  microphone access is allowed, while a previously denied or restricted state directs the user to
  System Settings → Privacy & Security → Speech Recognition. On macOS 26 and later, `SpeechAnalyzer`
  reports `notRequired` and `/voice allow` does not show a second prompt. macOS attributes these
  permissions to the app that runs the CLI, so `<app>` is that app. It is found first by the app
  bundle macOS records for processes an app starts (`__CFBundleIdentifier`: Cursor
  `com.todesktop.230313mzl4w4u92`, Windsurf `com.exafunction.windsurf`, VSCodium `com.vscodium`,
  Visual Studio Code `com.microsoft.VSCode` and `com.microsoft.VSCodeInsiders`), then by Cursor's own
  variable (`CURSOR_TRACE_ID`) when `TERM_PROGRAM` is `vscode` (Cursor and Windsurf are Visual Studio
  Code forks and set `TERM_PROGRAM=vscode` too), then by `TERM_PROGRAM` (Terminal, iTerm, Visual
  Studio Code, WezTerm, Ghostty, Warp, kitty, Alacritty, Hyper, Tabby), or "your terminal app" when
  it is unknown.
- **While listening** the status line says "Listening… (stops after a pause; sending anything else
  cancels)" and then shows the partial transcript. Dictation ends when the transcript has not
  changed for 2.5 seconds after the first words, after 60 seconds, or when newly sent input cancels
  it (the helper's `cancel`, nothing inserted). `/voice send` sends with the state at the moment the
  dictation ends (a turn that started or finished meanwhile is taken into account). An empty result inserts nothing ("Nothing was heard.").
- The first session-matching `ended` event owns the terminal outcome. Only `stopped`, `timeLimit` or
  `endOfAudio` may yield text; `cancelled` or `superseded` returns "Voice input was cancelled." and `error`
  returns the helper error message (or "Voice recognition failed."). Failed or cancelled
  dictation never inserts or sends a partial transcript. Later transcript events are ignored.
  A `stop` response with `no_session` is usable only after an observed successful terminal
  event; without one it fails closed. Input cancellation also wins while `stop` is pending.
- The transcript is text the user dictated; it is not marked as outside text and goes through the
  same submit path (and, when sending, the same permission and queue rules) as typed text.
- **Intended task.** `/voice send` sends into the task that was active when listening started: a
  prompt to that session when idle, a steering message to its running turn. If the active session
  changed while the user spoke, nothing is sent: the text is put in the draft with "The task changed
  while you were speaking, so the dictated text was not sent. It is in the draft." Partial
  transcripts only ever reach the status line; the final text is sent once.
- **A lost microphone** (helper protocol 5, `specs/voice-input.md`): when the microphone is
  unplugged or replaced while listening, the helper ends the session with `audio_device_lost`; the
  dictation answers "The microphone was disconnected or changed, so voice input stopped." and
  inserts or sends nothing, whichever engine transcribes.

## Remote dictation with this Mac's microphone (row 1685)

An Orvlet CLI running on another machine (reached over the user's own SSH) can dictate with this
Mac's microphone. Audio never leaves this Mac: the Mac records and transcribes with the user's
configured engine (the helper's on-device recognizer or local Whisper, exactly as `/voice` above)
and only the transcript text crosses the user's SSH tunnel.

- **Mac side, explicit start.** `orvlet voice serve` starts a dictation server bound to
  `127.0.0.1` only (default port 47815, `--port <n>` to choose; a port in use is an error). It
  generates a random 32-byte token (kept in memory and printed nowhere except as described below)
  and prints "Remote dictation is listening on 127.0.0.1:<port> until you press Ctrl-C." Nothing
  listens unless the user ran this command; it ends on Ctrl-C (SIGINT/SIGTERM) and closes every
  connection. The Mac's own voice setting and microphone permission apply: voice must be on here
  (`/voice on`), and dictation needs the microphone permission of the terminal app on this Mac
  (`/voice allow`), else each remote request answers that message and records nothing.
- **With SSH (`orvlet voice serve --ssh <destination> [--remote-port <n>] [-- <remote orvlet
  arguments>]`).** The remote end of the tunnel listens on `127.0.0.1:<remote port>` on the remote
  host; it is the Mac's port unless `--remote-port` chooses another (for a shared remote host where
  that port is taken, or a remote host that is this same machine). The Mac first writes the
  connection file on the remote host through `ssh <destination>` with the remote command
  `umask 077 && mkdir -p ~/.orvlet/cli && cat > ~/.orvlet/cli/remote-mic.json`, piping
  `{ "version": 1, "port": <remote port>, "token": "<token>" }` on stdin (the token is never on a
  command line or in an environment variable). It then runs `ssh -o ExitOnForwardFailure=yes -t -R
  127.0.0.1:<remote port>:127.0.0.1:<port> <destination> orvlet <arguments>` with the terminal
  attached. `ExitOnForwardFailure=yes` makes SSH end the session instead of starting the remote CLI
  when the remote port cannot be forwarded (for example another process on the remote host already
  listens there), so the remote CLI never sends the token to a listener that is not the tunnel.
  When that SSH session ends (the remote CLI exited, or the forward failed), the Mac removes the
  remote file (`rm -f ~/.orvlet/cli/remote-mic.json`, best effort) and stops the server; `serve`
  exits with the SSH session's exit status. The user's own SSH configuration, keys and agent are
  used; Orvlet stores no SSH credential.
- **Without `--ssh`.** The command prints the token once, with the instruction to run, on the
  remote host, `orvlet voice remote-connect --port <port>` and paste the token (read from stdin,
  not echoed; written to `~/.orvlet/cli/remote-mic.json` with mode 0600). The user forwards the port
  themselves (`ssh -R 127.0.0.1:<port>:127.0.0.1:<port> …`). `orvlet voice remote-connect --off`
  removes the file.
- **Remote side.** When `~/.orvlet/cli/remote-mic.json` exists and is valid, `/voice` and
  `/voice send` dictate through `http://127.0.0.1:<port>` instead of a local helper (the remote host
  needs no helper and no microphone). Voice must still be on there (`/voice on`). The TUI behaves as
  for local dictation: partial text in the status line, the final text in the draft or sent, other
  input cancels. An unreachable server answers "This Mac's microphone is not reachable. Start
  `orvlet voice serve` on your Mac (with --ssh, or forward the port yourself)." and nothing else
  happens. `/voice allow` on the remote host answers that permissions are granted on the Mac.
- **Protocol.** `POST /v1/dictation` with `Authorization: Bearer <token>` and an empty JSON body.
  A wrong or missing token answers 401 before anything starts, and the comparison is
  constant-time. One dictation at a time (a second request answers 409). The response is NDJSON:
  `{"type":"partial","text":…}` lines, then exactly one `{"type":"final","text":…}` or
  `{"type":"message","message":…}` (permission, off, nothing heard, cancelled, error). When the
  client disconnects (the remote CLI cancelled or exited, or the tunnel closed) the dictation is
  cancelled at once and the helper releases the microphone. Requests to any other path answer 404;
  the server reads at most 1 KiB of request body. There are no retries.
- **Ownership.** The Mac-side server and its dictation belong to `cli/src/voice/cli-voice-remote-server.ts`;
  the remote client to `cli/src/voice/cli-voice-remote-client.ts`, selected inside the existing CLI
  voice module. The TUI is unchanged: it still sees `TuiVoice.dictate`.

## Ownership

The TUI owns the draft and the status line; the CLI's voice module (`cli/src/voice/`) owns the
helper process, the private Orvlet Engine process (`cli-voice-engine.ts`) and the one dictation in
flight (a second `/voice` cancels the first; `cli-voice-whisper.ts` runs a local Whisper one). The
runtime and the session are unchanged: dictated text reaches them exactly like typed text.

## Verification

`apps/orvlet-cli/packages/cli/test/cli-voice.test.ts`: the real CLI voice module against fake helper
processes speaking protocol version 3 with scripted permissions and audio
(`tests/fixtures/fake-voice-helper.mjs`, never a device): off by default, `on`/`off` persistence,
permission missing without a start (and the app it names: Cursor and Windsurf told apart from
Visual Studio Code by bundle identifier or `CURSOR_TRACE_ID`), sequential microphone and
Speech Recognition authorization on `sfSpeech`, no Speech Recognition request on `SpeechAnalyzer`,
and no start when the legacy engine lacks that permission; partials and the pause rule, cancel, the
helper stopped afterwards, and the actual TUI (`@mbears/opentui-react` test renderer) putting a
dictation into the draft and sending `/voice send` as a steering message during an active turn.

`apps/orvlet-cli/packages/cli/test/cli-voice-outcomes-row1358.test.ts` adds terminal error,
cancellation/supersession, natural success, missing-session failure and cancellation-during-stop
checks through that helper. The actual TUI renderer verifies failed dictation cannot populate a
draft, start an idle prompt or steer an active turn; `/voice off` uses its existing abort path.

`apps/orvlet-cli/packages/cli/test/cli-voice-real-path-row1358.test.mjs` (opt-in: needs the built
helper and CLI, an Orvlet Engine executable and the two local models) drives the stock built CLI in a
private PTY with the real helper reading `say` recordings through `--allow-test-audio`, the real
private Orvlet Engine (Silero VAD + Whisper) and a scripted loopback provider selected as the
default model. Every CLI process runs under the repository's offline Seatbelt profile (loopback
only, no name resolution: the fixture mirrors `buildOfflineSeatbeltProfile` including the
mDNSResponder socket rule of commit 819fe367f, and first proves that a TCP connection to 1.1.1.1 is
refused with `EPERM`, that `example.com` does not resolve while `localhost` does, and records an
unsandboxed control lookup). Status messages are matched as the TUI shows them: the sidebar's
Status row cuts a message longer than 40 cells to 37 cells and "...". It checks consent, an idle spoken
prompt, a spoken steering message inside a running turn (sent with the typed-input delivery `auto`:
the runtime holds it as the running turn's pending input and the model receives it once, after
that turn's tool call, result and answer, in the same conversation; it is not an inline guide), review (`/voice` fills the draft, nothing is
sent until the edited text is submitted), a lost microphone, cancellation by other input, that every
turn used the selected model (requests of the runtime's memory extraction subagent are told apart
from task turns), and, after `/voice on` again and a restart, in a second CLI process, that the consent persisted and dictation
follows this Mac's real microphone authorization as the real helper reports it. In that second
process the test proxy (`tests/fixtures/voice-helper-test-audio-proxy.mjs`,
`VOICE_PROXY_REAL_PERMISSIONS=1`) never forwards `start`, `requestPermission`, `meetingStart` or
`installLanguage`, so nothing records or prompts. The run fails unless the helper log proves the live
microphone was never opened: every forwarded `start` names a recorded file and went to a helper
started with `--allow-test-audio` (which itself refuses the microphone).

Owner check (not run: it needs a microphone and can show macOS prompts): with the installed app,
`/voice on`, `/voice allow` (grant microphone access and, on macOS 14–25, Speech Recognition
access), `/voice` and speak once; confirm the text arrives and the microphone indicator turns off
afterwards.

`apps/orvlet-cli/packages/cli/test/cli-voice-remote-row1685.test.ts` (row 1685): the real server
and client over loopback with the fake helper fixture (scripted transcripts, never a device): a
final transcript reaches the remote client, partials arrive in order, a wrong token is refused with
401 and starts no helper, a second concurrent request gets 409, a client disconnect cancels the
dictation and stops the helper, the remote file's validation, and the SSH command lines built for
`--ssh` (token only on stdin). The scripted PTY run drives `orvlet voice serve` and a second CLI
with its own HOME through the loopback port. Owner checks (not run): SSH to a second account, and a
live microphone dictation through the tunnel.

