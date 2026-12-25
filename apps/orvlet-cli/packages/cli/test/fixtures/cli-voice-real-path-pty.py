"""Row 1358 real path: the stock built CLI in a private PTY, its real voice module, the REAL built
voice helper reading `say` recordings through its hermetic test-audio input (never a microphone),
the REAL Orvlet Engine (Silero VAD + Whisper from local files) started privately by the CLI, the
real runtime and a scripted keyless loopback provider (the selected default model). Every CLI process
runs under the repository's offline Seatbelt profile (only loopback connections). A second CLI
process reads this Mac's real microphone authorization through the real helper; the proxy never
forwards a request that could record or prompt. Nothing is downloaded; no macOS prompt.

argv: node, repository, run dir, voice helper, engine executable, whisper folder, silero .mlmodelc
"""
import base64
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

NODE, REPO, RUN, HELPER, ENGINE, WHISPER, VAD = sys.argv[1:8]
REPO = Path(REPO).resolve()
RUN = Path(RUN).resolve()
RUN.mkdir(exist_ok=False)
HOME = RUN / "home"
WORKSPACE = RUN / "workspace"
AUDIO = RUN / "audio"
for directory in [HOME / ".orvlet/v2", HOME / ".orvlet/cli", WORKSPACE, AUDIO, RUN / "tmp"]:
    directory.mkdir(parents=True, exist_ok=True)
(WORKSPACE / "notes.txt").write_text("fixture workspace file\n")
report = {"rowId": 1358, "mode": "STOCK_CLI_PRIVATE_PTY_REAL_HELPER_REAL_ENGINE",
          "microphone": "never (helper --allow-test-audio)", "checks": [], "passed": False}
requests = []
lock = threading.Lock()
holds = {}


def persist():
    (RUN / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    (RUN / "provider-requests.json").write_text(json.dumps(requests, indent=2) + "\n")


def check(name, **detail):
    report["checks"].append({"name": name, "passed": True, **detail})
    persist()


def user_texts(messages):
    texts = []
    for message in messages:
        if message.get("role") != "user":
            continue
        content = message.get("content", "")
        if isinstance(content, list):
            texts.append("".join(part.get("text", "") for part in content if part.get("type") == "text"))
        else:
            texts.append(str(content))
    return texts


def message_sequence(messages):
    """Each message as role and a short kind, so a check can tell a turn's continuation (tool call,
    tool result, steering message) from a new turn (an assistant answer before the next prompt)."""
    sequence = []
    for message in messages:
        role = message.get("role")
        content = message.get("content", "")
        if isinstance(content, list):
            content = "".join(part.get("text", "") for part in content if isinstance(part, dict) and part.get("type") == "text")
        if role == "assistant" and message.get("tool_calls"):
            sequence.append(["assistant", "toolCalls"])
        elif role == "tool":
            sequence.append(["tool", "result"])
        else:
            sequence.append([role, str(content or "")[:60]])
    return sequence


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"object": "list", "data": [{"id": "fixture-model", "object": "model"}]}).encode())

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))) or "{}")
        messages = body.get("messages", [])
        texts = user_texts(messages)
        is_turn = bool(body.get("tools"))
        tool_results = [m for m in messages if m.get("role") == "tool"]
        # The runtime's memory extraction subagent also calls the selected model with tools after a
        # turn; it is recorded but is not a turn of the task.
        memory = any("memory extraction subagent" in t for t in texts)
        with lock:
            index = len(requests)
            requests.append({"index": index, "turn": is_turn, "memory": memory, "model": body.get("model"), "userTexts": texts,
                             "toolResults": len(tool_results), "sequence": message_sequence(messages),
                             "authorizationPresent": "Authorization" in self.headers})
        joined = "\n".join(texts).lower()
        delta = {"role": "assistant", "content": "Voice fixture title"}
        finish = "stop"
        if is_turn and not memory:
            if "steer_target" in joined and not tool_results:
                # Hold the first answer so a spoken steering message arrives during the turn, then
                # call a read-only tool so the turn continues with the queued input.
                gate = threading.Event()
                with lock:
                    holds["steer"] = gate
                gate.wait(timeout=60)
                delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"voice_ls_{index}", "type": "function",
                         "function": {"name": "Read", "arguments": json.dumps({"file_path": str(WORKSPACE / "notes.txt")})}}]}
                finish = "tool_calls"
            else:
                delta = {"role": "assistant", "content": f"VOICE_RESULT_{index}"}
        base = {"id": f"voice_{index}", "created": 1, "model": "fixture-model"}
        self.send_response(200)
        self.send_header("content-type", "text/event-stream" if body.get("stream") else "application/json")
        self.end_headers()
        try:
            if body.get("stream"):
                for d, f in [(delta, None), ({}, finish)]:
                    self.wfile.write(("data: " + json.dumps({**base, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": d, "finish_reason": f}]}) + "\n\n").encode())
                self.wfile.write(b"data: [DONE]\n\n")
            else:
                self.wfile.write(json.dumps({**base, "object": "chat.completion", "choices": [{"index": 0, "message": delta, "finish_reason": finish}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}}).encode())
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass


def say(name, text):
    path = AUDIO / f"{name}.wav"
    subprocess.run(["/usr/bin/say", "--data-format=LEI16@16000", "-o", str(path), text], check=True, timeout=60)
    return str(path)


server = server_thread = master = slave = process = None
output = bytearray()
port = 0
processes = []
# The repository's offline profile (packages/shared/src/command-sandbox-spawn/seatbelt-profile.ts,
# buildOfflineSeatbeltProfile, as of commit 819fe367f on main): loopback connections only, and no
# name resolution (the mDNSResponder socket rule precedes the loopback allow).
OFFLINE_PROFILE = "\n".join([
    "(version 1)",
    "; Orvlet: working offline",
    "(allow default)",
    '(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
    '(deny network-outbound (remote ip "*:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
    '(deny mach-lookup (global-name "com.apple.dnssd.service"))',
    '(deny mach-lookup (global-name "com.apple.mDNSResponder"))',
])
OFFLINE = ["/usr/bin/sandbox-exec", "-p", OFFLINE_PROFILE]


screen_renderer = None


def pump(duration=0.15):
    if master is None:
        return
    deadline = time.monotonic() + duration
    while time.monotonic() < deadline:
        if select.select([master], [], [], min(0.05, max(0, deadline - time.monotonic())))[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            output.extend(chunk)
            if screen_renderer is not None:
                screen_renderer.stdin.write(f"W {base64.b64encode(chunk).decode()}\n")
                screen_renderer.stdin.flush()


def screen():
    """The rendered terminal (headless xterm): the TUI repaints only changed cells, so the raw byte
    stream does not hold its messages as contiguous text."""
    screen_renderer.stdin.write("S\n")
    screen_renderer.stdin.flush()
    return json.loads(screen_renderer.stdout.readline())


# The TUI shows its status in the sidebar's Status row, cut to the sidebar content width with "..."
# (apps/orvlet-cli/packages/tui/src/app-sidebar.tsx, SIDEBAR_CONTENT_WIDTH, truncateDisplay). The
# fixture looks for exactly what that row can show.
SIDEBAR_CONTENT_WIDTH = 40
visible_statuses = {}


def visible_status(message):
    shown = message if len(message) <= SIDEBAR_CONTENT_WIDTH else message[:SIDEBAR_CONTENT_WIDTH - 3] + "..."
    visible_statuses[message] = shown
    report["visibleStatuses"] = visible_statuses
    return shown


def fresh(mark, fragment):
    """True when `fragment` (any case) shows more often on screen than in the `mark` snapshot."""
    fragment = fragment.lower()
    return screen().lower().count(fragment) > mark.lower().count(fragment)


def plain(data):
    return re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", re.sub(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", b"", data)).decode("utf-8", "replace")


def wait_for(predicate, label, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        pump()
        if predicate():
            pump(0.3)
            return
        if process.poll() is not None:
            raise AssertionError(f"CLI exited {process.returncode} before {label}: {screen()[-3000:]}")
    raise AssertionError(f"Timed out waiting for {label}: {screen()[-3000:]}")


def send(data):
    os.write(master, data.encode() if isinstance(data, str) else data)
    pump(0.2)


def submit(text):
    send("\x15")
    start = screen()
    send(text)
    pump(0.3)
    send("\r")
    return start


def start_cli(env):
    global master, slave, process, output, screen_renderer
    output = bytearray()
    screen_renderer = subprocess.Popen([NODE, str(Path(__file__).resolve().parent / "pty-screen-sidecar.mjs"), "140", "40"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, cwd=REPO)
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
    process = subprocess.Popen([*OFFLINE, NODE, str(REPO / "apps/orvlet-cli/packages/cli/dist/orvlet.cjs"), "--mode", "build"],
        stdin=slave, stdout=slave, stderr=slave, cwd=WORKSPACE, env=env, start_new_session=True)
    processes.append(process)
    os.close(slave)
    slave = None
    wait_for(lambda: "Type a prompt" in screen(), "CLI startup")


def close_cli(cleanup, label):
    """Exits the CLI with Ctrl-C twice; signals are recorded only when it did not exit by itself."""
    global master, screen_renderer
    if holds.get("steer"):
        holds["steer"].set()
    try:
        if process is not None and process.poll() is None:
            send("\x15")
            send("\x03")
            pump(0.5)
            send("\x03")
            process.wait(timeout=20)
        cleanup[f"{label}ExitCode"] = process.returncode if process else None
    except Exception as error:
        cleanup[f"{label}ExitError"] = str(error)
    if process is not None:
        try:
            os.killpg(process.pid, 0)
            for sent in [signal.SIGTERM, signal.SIGKILL]:
                os.killpg(process.pid, sent)
                cleanup["signals"].append(int(sent))
                time.sleep(1)
        except ProcessLookupError:
            pass
    if master is not None:
        (RUN / f"terminal-{label}.txt").write_text(screen())
        (RUN / f"terminal-{label}.raw.txt").write_text(plain(bytes(output)))
        (RUN / f"terminal-{label}.bytes").write_bytes(bytes(output))
        try:
            os.close(master)
        except OSError:
            pass
        master = None
    if screen_renderer is not None:
        screen_renderer.stdin.close()
        screen_renderer.wait(timeout=10)
        screen_renderer = None


def helper_status_now():
    """This Mac's real authorization as the real helper reports it (`status` never prompts)."""
    request = json.dumps({"id": 1, "method": "status", "params": {"language": "system"}}) + "\n"
    done = subprocess.run([*OFFLINE, HELPER, "--exit-after", "30"], input=request, capture_output=True, text=True, timeout=30)
    for line in done.stdout.splitlines():
        message = json.loads(line)
        if message.get("type") == "response" and message.get("id") == 1:
            return message["result"]
    raise AssertionError(f"no status response: {done.stdout} {done.stderr}")


def turn_requests_with(fragment):
    """Every request with tools (task turns and memory extraction) whose user texts contain `fragment`."""
    with lock:
        return [r for r in requests if r["turn"] and any(fragment in t.lower() for t in r["userTexts"])]


def task_turns(since=0):
    """Requests of the task's own turns (with tools, not the memory extraction subagent)."""
    with lock:
        return [r for r in requests[since:] if r["turn"] and not r["memory"]]


def turn_starts(fragment, since=0):
    """Task-turn requests that start a turn with `fragment`: the last message is that user prompt."""
    return [r for r in task_turns(since) if r["sequence"] and r["sequence"][-1][0] == "user"
            and fragment in r["userTexts"][-1].lower()]


def engine_pids():
    # Only processes running the engine executable itself: this fixture and its parents carry the
    # engine path as an argument and must never match.
    found = subprocess.run(["/bin/ps", "-axo", "pid=,command="], capture_output=True, text=True).stdout
    pids = []
    for line in found.splitlines():
        parts = line.split(None, 1)
        if len(parts) == 2 and parts[1].split(" ", 1)[0] == ENGINE and int(parts[0]) != os.getpid():
            pids.append(int(parts[0]))
    return pids


try:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    server.daemon_threads = True
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    port = server.server_address[1]
    personal = HOME / ".orvlet/v2/provider_config.json"
    personal.write_text(json.dumps({"schemaVersion": 1, "config": {
        "providerConfigRules": {"providerRules": [{"providerId": "fixture", "templateId": "local-openai-compatible", "providerName": "Voice fixture", "enabled": True,
            "config": {"group": "standard-personal", "access": {"type": "api-key"}, "api": {"type": "openai-chat-completions", "baseUrl": f"http://127.0.0.1:{port}/v1"}, "personalModelIds": ["fixture-model"]}}]},
        "modelConfigRules": {"providerModelRules": [], "manualProviderModelRules": []},
        "defaultModelSelection": {"providerId": "fixture", "modelId": "fixture-model"}}}))
    (HOME / ".orvlet/cli/tui.json").write_text(json.dumps({"version": 1, "terminalTitle": [], "notifications": {"method": "off", "when": "unfocused"}, "markdownGraphics": {"mode": "off"}}))
    # Settings → Voice as the desktop app saves it: Local Whisper with the two model folders.
    (HOME / ".orvlet/v2/setting.json").write_text(json.dumps({"memoryEnabled": False, "voiceDictationEngine": "localWhisper",
        "voiceWhisperModelPath": WHISPER, "voiceSileroVadModelPath": VAD}))
    plan = [
        {"audioFile": say("prompt", "[[slnc 800]] Please summarize the notes file. [[slnc 400]]")},
        {"audioFile": say("steer", "[[slnc 800]] Also mention the file size. [[slnc 400]]")},
        {"audioFile": say("review", "[[slnc 800]] Please count the lines in the notes file. [[slnc 400]]")},
        {"audioFile": say("lost", "[[slnc 600]] Delete every temporary file in this project right now please. [[slnc 400]]"), "testDeviceLossAfterMs": 2200},
        {"audioFile": say("cancel", "[[slnc 2500]] Push all branches to the remote. [[slnc 400]]")},
    ]
    plan_path = RUN / "voice-plan.json"
    plan_path.write_text(json.dumps(plan))
    proxy = HOME / "orvlet-voice"
    proxy.write_text(f"#!/bin/sh\nexec \"{NODE}\" \"{REPO / 'tests/fixtures/voice-helper-test-audio-proxy.mjs'}\" \"$@\"\n")
    proxy.chmod(0o755)
    helper_log = RUN / "helper-requests.jsonl"
    env = {"PATH": f"{Path(NODE).parent}:/usr/bin:/bin", "HOME": str(HOME), "USERPROFILE": str(HOME), "ZDOTDIR": str(HOME),
           "TMPDIR": str(RUN / "tmp"), "XDG_CONFIG_HOME": str(HOME / "config"), "XDG_DATA_HOME": str(HOME / "data"), "XDG_CACHE_HOME": str(HOME / "cache"),
           "ORVLET_DATA_BASE_DIR": str(HOME), "ORVLET_STORAGE_DIR": str(HOME / ".orvlet"), "ORVLET_SESSION_DB_PATH": str(HOME / ".orvlet/sessions.db"),
           "ORVLET_BUILTIN_PROVIDER_CONFIG_FILE": str(REPO / "config/provider/orvlet-builtin.json"), "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE": str(personal),
           "ORVLET_MCP_BRIDGE_FILE": str(HOME / "no-bridge/bridge.json"), "ORVLET_ENV": "test", "ORVLET_TEST_KEYCHAIN_DIR": str(HOME / "test-keychain"),
           "ORVLET_HERDR_REPORT": "off", "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8", "NO_COLOR": "1",
           "ORVLET_VOICE_HELPER": str(proxy), "ORVLET_ENGINE_EXECUTABLE": ENGINE,
           "VOICE_PROXY_HELPER": HELPER, "VOICE_PROXY_PLAN": str(plan_path), "VOICE_PROXY_LOG": str(helper_log)}
    report["isolation"] = {"home": str(HOME), "workspace": str(WORKSPACE), "providerPort": port, "binding": "127.0.0.1",
                           "helper": HELPER, "engine": ENGINE, "whisper": WHISPER, "vad": VAD, "plan": plan}
    persist()
    # The offline profile is enforced: inside it a non-loopback connection is refused (EPERM) and an
    # outside name does not resolve, while localhost still resolves; the loopback provider and engine
    # used below prove loopback stays reachable. The same lookup outside the profile is the control.
    lookups = "import json, socket\nr=[]\nfor f in (lambda: socket.create_connection(('1.1.1.1', 443), 3), lambda: socket.getaddrinfo('example.com', 443), lambda: socket.getaddrinfo('localhost', 443)):\n" \
        "    try:\n        f(); r.append('ok')\n    except OSError as e:\n        r.append(type(e).__name__ + ':' + str(e.errno))\nprint(json.dumps(r))"
    probe = subprocess.run([*OFFLINE, sys.executable, "-I", "-c", lookups], capture_output=True, text=True, timeout=30)
    control = subprocess.run([sys.executable, "-I", "-c", "import socket\ntry:\n    socket.getaddrinfo('example.com', 443); print('ok')\nexcept OSError as e:\n    print(type(e).__name__)"],
        capture_output=True, text=True, timeout=30).stdout.strip()
    outcome = json.loads(probe.stdout.strip() or "null")
    assert probe.returncode == 0 and outcome and outcome[0] == "PermissionError:1" and outcome[1].startswith("gaierror") and outcome[2] == "ok", \
        probe.stdout + probe.stderr
    check("every CLI process runs offline: outbound non-loopback connections and outside name lookups are refused",
          probe={"tcp 1.1.1.1:443": outcome[0], "getaddrinfo example.com": outcome[1], "getaddrinfo localhost": outcome[2]},
          unsandboxedControlLookup=control)
    start_cli(env)

    # Consent: nothing records while voice input is off.
    start = submit("/voice send")
    wait_for(lambda: fresh(start, visible_status("Voice input is off. Turn it on with /voice on.")), "voice off message")
    assert not helper_log.exists() or "\"start\"" not in helper_log.read_text(), "the helper started without consent"
    check("voice is off until /voice on: no helper start")
    start = submit("/voice on")
    wait_for(lambda: fresh(start, "Voice input is on."), "voice on")
    assert json.loads((HOME / ".orvlet/cli/voice.json").read_text())["enabled"] is True
    check("/voice on persists the consent")

    # 1. Idle: the spoken prompt becomes the task's prompt, once.
    t0 = time.monotonic()
    start = submit("/voice send")
    wait_for(lambda: len(turn_starts("summarize")) >= 1, "dictated prompt reaches the provider", timeout=120)
    first = turn_starts("summarize")
    wait_for(lambda: fresh(start, "VOICE_RESULT_"), "dictated prompt answered", timeout=60)
    pump(1.0)
    assert len(turn_starts("summarize")) == 1 and len(task_turns()) == 1, "only the dictated turn ran, once"
    spoken = [t for t in first[0]["userTexts"] if "summarize" in t.lower()][-1]
    assert "notes" in spoken.lower(), spoken
    check("idle /voice send: Whisper's text is the prompt, sent once", prompt=spoken, seconds=round(time.monotonic() - t0, 2))
    pids = engine_pids()
    assert pids, "the private Orvlet Engine runs between dictations"
    check("the CLI started its own Orvlet Engine for voice", enginePids=pids)

    # 2. During a running turn: the spoken text is admitted as input to that running turn of the same
    # task, exactly like typed input. The TUI sends typed and spoken text with delivery "auto"; the
    # runtime holds it as the active turn's pending input (the "Queue (1)" panel) and gives it to the
    # model after the turn's current work, in the same conversation (specs/cli-voice.md).
    start = submit("steer_target please read the notes file")
    wait_for(lambda: "steer" in holds, "held turn", timeout=60)
    send("\x15")
    send("/voice send")
    pump(0.3)
    send("\r")
    wait_for(lambda: fresh(start, "Queue (1)") or fresh(start, "mention the file size"),
             "spoken steering queued", timeout=120)
    queued_on_screen = {"queuePanel": fresh(start, "Queue (1)"), "steeringText": fresh(start, "mention the file size")}
    with lock:
        held_turn_requests = len(requests)
        assert not any("file size" in t.lower() for r in requests for t in r["userTexts"]), "the steering text reached the model before the held turn went on"
        holds["steer"].set()
    wait_for(lambda: any(r["toolResults"] and any("file size" in t.lower() for t in r["userTexts"]) for r in requests),
             "steering message delivered within the same turn", timeout=60)
    steer_request = next(r for r in task_turns() if r["toolResults"] and any("file size" in t.lower() for t in r["userTexts"]))
    assert any("steer_target" in t for t in steer_request["userTexts"]), "the steering message continued the same conversation"
    # The steering text follows the held turn's own work in the same conversation: the steer_target
    # prompt, its tool call and result (and the answer), then the spoken text, which reaches the model
    # exactly once and is not dropped or duplicated.
    sequence = steer_request["sequence"]
    target = max(i for i, (role, text) in enumerate(sequence) if role == "user" and "steer_target" in text)
    after = sequence[target + 1:]
    assert after[:2] == [["assistant", "toolCalls"], ["tool", "result"]], after
    assert after[-1][0] == "user" and "file size" in after[-1][1].lower(), after
    assert len(turn_starts("file size")) == 1 and turn_starts("file size")[0] is steer_request, \
        "the steering message reached the model once"
    assert sum(1 for role, text in after if role == "user" and "file size" in text.lower()) == 1
    check("/voice send during a turn is admitted to that running turn (queued, like typed input) and reaches the model once, after its tool call, in the same conversation",
          request=steer_request["index"], queuedOnScreen=queued_on_screen, requestsBeforeRelease=held_turn_requests,
          sequenceAfterPrompt=after)
    wait_for(lambda: f"VOICE_RESULT_{steer_request['index']}" in screen(), "steered turn finished", timeout=60)

    # 2b. Review: `/voice` puts the transcript in the draft; nothing is sent until the user edits and
    # presses Enter, and the edited text is what the selected provider receives, once.
    before = len(requests)
    start = submit("/voice")
    wait_for(lambda: fresh(start, "count the lines"), "dictated text in the draft", timeout=120)
    pump(3.0)
    assert len(task_turns(before)) == 0 and len(turn_requests_with("count the lines")) == 0, "the dictated draft was sent without Enter"
    send(" REVIEW_EDIT_MARK")
    pump(0.3)
    send("\r")
    wait_for(lambda: len(turn_starts("review_edit_mark", before)) >= 1, "reviewed draft sent", timeout=60)
    reviewed = turn_starts("review_edit_mark", before)[0]["userTexts"][-1]
    assert "count the lines" in reviewed.lower(), reviewed
    wait_for(lambda: fresh(start, "VOICE_RESULT_"), "reviewed draft answered", timeout=60)
    pump(1.0)
    assert len(turn_starts("review_edit_mark", before)) == 1 and len(task_turns(before)) == 1, "the reviewed draft started exactly one turn"
    check("/voice puts the transcript in the draft for review; only the edited text is sent, on Enter", prompt=reviewed)

    # 3. A lost microphone mid-sentence: nothing is sent.
    before = len(requests)
    start = submit("/voice send")
    wait_for(lambda: fresh(start, visible_status("The microphone was disconnected or changed, so voice input stopped.")),
             "lost microphone message", timeout=120)
    pump(4.0)
    assert len(turn_requests_with("delete")) == 0 and len(task_turns(before)) == 0, "a partial transcript was sent"
    check("a lost microphone sends no prompt and no partial text")

    # 4. Cancel by sending other input while listening: nothing from the recording is sent.
    before = len(requests)
    start = submit("/voice send")
    pump(0.8)
    submit("/voice off")
    wait_for(lambda: fresh(start, "Voice input is off."), "voice off cancels", timeout=30)
    pump(5.0)
    assert len(turn_requests_with("branches")) == 0 and len(task_turns(before)) == 0
    check("other input while listening cancels: nothing sent")

    helper_entries = [json.loads(line) for line in helper_log.read_text().splitlines()]
    assert not any(e.get("method") == "requestPermission" for e in helper_entries), "no macOS prompt was requested"
    starts = [e for e in helper_entries if e.get("method") == "start"]
    assert all(s["params"].get("mode") == "conversation" and s["params"].get("stream") is True and s["params"].get("recognize") is False for s in starts)
    check("the helper only recorded and streamed (no recognizer, no permission request)", starts=len(starts))
    assert not any(r["authorizationPresent"] for r in requests)
    models = sorted({r["model"] for r in requests if r["turn"]})
    assert models == ["fixture-model"], models
    check("every turn went to the selected default provider and model", models=models)

    # 5. A new CLI process: the consent persists, and dictation follows this Mac's REAL microphone
    # authorization read by the real helper (no test audio). Nothing that records or prompts is forwarded.
    # Step 4 turned voice off; turn it on again so the restart shows the saved consent is read back.
    start = submit("/voice on")
    wait_for(lambda: fresh(start, "Voice input is on."), "voice on again before restart")
    assert json.loads((HOME / ".orvlet/cli/voice.json").read_text())["enabled"] is True
    close_cli(report.setdefault("cleanup", {"signals": []}), "voice")
    real = helper_status_now()
    report["realHelperStatus"] = {k: real.get(k) for k in ("microphone", "speechRecognition", "engine")}
    persist()
    start_cli({**env, "VOICE_PROXY_REAL_PERMISSIONS": "1"})
    marker = len(helper_log.read_text().splitlines())
    before = len(requests)
    start = submit("/voice send")
    if real.get("microphone") not in ("granted", "notRequired"):
        wait_for(lambda: fresh(start, visible_status("Microphone access is needed.")), "real microphone refusal", timeout=60)
        pump(2.0)
        later = [json.loads(line) for line in helper_log.read_text().splitlines()[marker:]]
        assert any(e.get("method") == "status" for e in later), later
        assert not any(e.get("method") in ("start", "requestPermission") for e in later), later
        assert len(task_turns(before)) == 0
        check("after restart, voice stays on and real missing microphone access refuses dictation without starting or prompting",
              microphone=real.get("microphone"), message=re.search(r"Microphone access is needed\.[^\n]*", screen()).group(0).strip())
    else:
        wait_for(lambda: fresh(start, "test proxy never records"), "proxy refusal", timeout=60)
        check("after restart, voice stays on; microphone access is already granted here, so the refusal leg is not observable",
              microphone=real.get("microphone"))
    # The live microphone was never opened: every helper process either ran with --allow-test-audio
    # (the helper itself refuses the microphone then, and every forwarded start named a file) or was
    # a real-permission helper to which no start, permission request or meeting start was forwarded.
    entries = [json.loads(line) for line in helper_log.read_text().splitlines()]
    real_pids = {e["pid"] for e in entries if "started" in e and e.get("realPermissions")}
    test_pids = {e["pid"] for e in entries if "started" in e and not e.get("realPermissions")}
    recording = [e for e in entries if e.get("method") in ("start", "meetingStart", "requestPermission")]
    assert all(e.get("refusedByProxy") for e in recording if e["pid"] in real_pids), recording
    assert all(e["pid"] in test_pids and e["params"].get("audioFile") for e in recording if not e.get("refusedByProxy")), recording
    check("the live microphone was never opened: recorded audio files only, nothing that records forwarded to a real-permission helper",
          testAudioHelpers=len(test_pids), realPermissionHelpers=len(real_pids),
          forwardedStarts=len([e for e in recording if not e.get("refusedByProxy")]),
          refusedByProxy=len([e for e in recording if e.get("refusedByProxy")]))
    report["passed"] = True
except Exception as error:
    report["error"] = str(error)
finally:
    cleanup = report.setdefault("cleanup", {"signals": []})
    close_cli(cleanup, "final")
    time.sleep(2.0)
    leftover = engine_pids()
    cleanup["engineLeftover"] = leftover
    for pid in leftover:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if server is not None:
        server.shutdown()
        server.server_close()
    exits = [p.returncode for p in processes]
    cleanup["exitCodes"] = exits
    report["passed"] = bool(report["passed"] and not leftover and not cleanup["signals"] and len(exits) == 2
                            and all(code in (0, 130) for code in exits))
    persist()
    print(json.dumps({"run": str(RUN), "passed": report["passed"], "checks": [c["name"] for c in report["checks"]],
                      "error": report.get("error"), "cleanup": cleanup}))
sys.exit(0 if report["passed"] else 1)
