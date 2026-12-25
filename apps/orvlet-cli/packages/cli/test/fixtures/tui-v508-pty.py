"""Scripted PTY run of the stock built CLI for specs/tui-v508-terminal-additions.md and the remote
dictation path of specs/cli-voice.md (rows 1649, 1651, 1652, 1663, 1669, 1670, 1671, 1685).

argv: node repo run-dir [all|pet|screen-reader]. `pet` runs only the row 1670 footer-pet phase (running, input,
done and idle sprites during a real turn, custom sprite files, reduced motion, the 72-column limit).
Disposable HOMEs, a scripted keyless provider on 127.0.0.1, the fake voice
helper (tests/fixtures/fake-voice-helper.mjs: scripted transcripts, never a microphone). The screen
is rendered by a headless xterm sidecar. Nothing outside the run directory is touched."""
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

NODE = sys.argv[1]
REPO = Path(sys.argv[2]).resolve()
RUN = Path(sys.argv[3]).resolve()
RUN.mkdir(parents=True, exist_ok=False)
PHASE = sys.argv[4] if len(sys.argv) > 4 else "all"
assert PHASE in ("all", "pet", "screen-reader"), PHASE
CLI = REPO / "apps/orvlet-cli/packages/cli/dist/orvlet.cjs"
SIDECAR = REPO / "apps/orvlet-cli/packages/cli/test/fixtures/pty-screen-sidecar.mjs"
FAKE_HELPER = REPO / "tests/fixtures/fake-voice-helper.mjs"
report = {"rows": [1649, 1651, 1652, 1663, 1669, 1670, 1671, 1685], "mode": "STOCK_BUILT_CLI_PRIVATE_PTY", "checks": [], "passed": False}
requests = []
lock = threading.Lock()
SLOW_SECONDS = 3.0
MARKDOWN = "Plan:\n\n```ts\nconst answer = 42;\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |"


def persist():
    (RUN / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    (RUN / "provider-requests.json").write_text(json.dumps(requests, indent=2) + "\n")


def ok(name, **details):
    report["checks"].append({"name": name, "passed": True, **details})
    persist()
    print("PASS", name, flush=True)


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
        texts = []
        for message in messages:
            if message.get("role") == "user":
                content = message.get("content", "")
                texts.append("".join(p.get("text", "") for p in content if p.get("type") == "text") if isinstance(content, list) else str(content))
        last_user = texts[-1] if texts else ""
        is_turn = bool(body.get("tools"))
        after_tool = bool(messages) and messages[-1].get("role") == "tool"
        with lock:
            requests.append({"turn": is_turn, "user": last_user[:2000], "afterTool": after_tool, "at": time.time()})
        if is_turn and "SLOW-ME" in last_user and not after_tool:
            # Keeps the turn running long enough to watch the footer pet animate (row 1670).
            time.sleep(SLOW_SECONDS)
        if is_turn and "APPROVAL-ME" in last_user and not after_tool:
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "w1", "type": "function", "function": {"name": "Write", "arguments": json.dumps({"file_path": str(RUN / "refused-write.txt"), "content": "x"})}}]}
            finish = "tool_calls"
        elif is_turn and "MARKDOWN-ME" in last_user:
            delta, finish = {"role": "assistant", "content": MARKDOWN}, "stop"
        else:
            delta, finish = {"role": "assistant", "content": "FIXTURE_REPLY" if is_turn else "Fixture title"}, "stop"
        base = {"id": "v508", "created": 1, "model": "fixture-model"}
        self.send_response(200)
        self.send_header("content-type", "text/event-stream" if body.get("stream") else "application/json")
        self.end_headers()
        try:
            if body.get("stream"):
                for d, f in [(delta, None), ({}, finish)]:
                    self.wfile.write(("data: " + json.dumps({**base, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": d, "finish_reason": f}]}) + "\n\n").encode())
                self.wfile.write(b"data: [DONE]\n\n")
            else:
                self.wfile.write(json.dumps({**base, "object": "chat.completion", "choices": [{"index": 0, "message": delta, "finish_reason": finish}], "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}).encode())
        except (BrokenPipeError, ConnectionResetError):
            pass


server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
threading.Thread(target=server.serve_forever, daemon=True).start()
PORT = server.server_address[1]


def make_home(name):
    home = RUN / name
    workspace = home / "project"
    for directory in [home / ".orvlet/v2", home / ".orvlet/cli", workspace, home / "tmp"]:
        directory.mkdir(parents=True, exist_ok=True)
    personal = home / ".orvlet/v2/provider_config.json"
    personal.write_text(json.dumps({"schemaVersion": 1, "config": {
        "providerConfigRules": {"providerRules": [{"providerId": "fixture", "templateId": "local-openai-compatible", "providerName": "Fixture", "enabled": True,
            "config": {"group": "standard-personal", "access": {"type": "api-key"}, "api": {"type": "openai-chat-completions", "baseUrl": f"http://127.0.0.1:{PORT}/v1"}, "personalModelIds": ["fixture-model"]}}]},
        "modelConfigRules": {"providerModelRules": [], "manualProviderModelRules": []},
        "defaultModelSelection": {"providerId": "fixture", "modelId": "fixture-model"}}}))
    (home / ".orvlet/v2/setting.json").write_text(json.dumps({"memoryEnabled": False}))
    (home / ".orvlet/cli/tui.json").write_text(json.dumps({"version": 1, "markdownGraphics": {"mode": "off"}, "notifications": {"method": "off"}}))
    for skill in ["fxa", "fxb"]:
        directory = workspace / ".orvlet/skills" / skill
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "SKILL.md").write_text(f"---\nname: {skill}\ndescription: Fixture skill {skill}.\n---\n\nInstructions {skill}.\n")
    env = {"PATH": f"{Path(NODE).parent}:/usr/bin:/bin", "HOME": str(home), "USERPROFILE": str(home), "ZDOTDIR": str(home),
           "TMPDIR": str(home / "tmp"), "XDG_CONFIG_HOME": str(home / "config"), "XDG_DATA_HOME": str(home / "data"), "XDG_CACHE_HOME": str(home / "cache"),
           "ORVLET_DATA_BASE_DIR": str(home), "ORVLET_STORAGE_DIR": str(home / ".orvlet"), "ORVLET_SESSION_DB_PATH": str(home / ".orvlet/sessions.db"),
           "ORVLET_BUILTIN_PROVIDER_CONFIG_FILE": str(REPO / "config/provider/orvlet-builtin.json"), "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE": str(personal),
           "ORVLET_MCP_BRIDGE_FILE": str(home / "no-bridge/bridge.json"), "ORVLET_ENV": "test", "ORVLET_TEST_KEYCHAIN_DIR": str(home / "test-keychain"),
           "ORVLET_HERDR_REPORT": "off", "ORVLET_VOICE_HELPER": str(home / "no-helper"), "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8"}
    return home, workspace, env


class Term:
    def __init__(self, argv, env, cwd, cols=140, rows=40, sidecar=True):
        self.output = bytearray()
        self.sidecar = subprocess.Popen([NODE, str(SIDECAR), str(cols), str(rows)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, cwd=REPO) if sidecar else None
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        self.process = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, cwd=cwd, env=env, start_new_session=True)
        os.close(slave)

    def pump(self, duration=0.15):
        deadline = time.monotonic() + duration
        while time.monotonic() < deadline:
            if select.select([self.master], [], [], 0.05)[0]:
                try:
                    chunk = os.read(self.master, 65536)
                except OSError:
                    return
                if not chunk:
                    return
                self.output.extend(chunk)
                if self.sidecar:
                    self.sidecar.stdin.write(f"W {base64.b64encode(chunk).decode()}\n")
                    self.sidecar.stdin.flush()

    def screen(self):
        if not self.sidecar:
            return plain(bytes(self.output))
        self.sidecar.stdin.write("S\n")
        self.sidecar.stdin.flush()
        return json.loads(self.sidecar.stdout.readline())

    def resize(self, cols, rows):
        """Resizes the PTY and the rendered screen, then tells the CLI (SIGWINCH to its group)."""
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        if self.sidecar:
            self.sidecar.stdin.write(f"R {cols} {rows}\n")
            self.sidecar.stdin.flush()
        os.killpg(self.process.pid, signal.SIGWINCH)
        self.pump(0.5)

    def send(self, data, settle=0.25):
        os.write(self.master, data.encode() if isinstance(data, str) else data)
        self.pump(settle)

    def wait(self, predicate, label, timeout=60):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.pump()
            if predicate(self.screen()):
                self.pump(0.3)
                return self.screen()
            if self.process.poll() is not None:
                raise AssertionError(f"exited {self.process.returncode} before {label}:\n{self.screen()[-3000:]}")
        raise AssertionError(f"timed out waiting for {label}:\n{self.screen()[-3000:]}")

    def close(self, label):
        result = {"label": label}
        try:
            if self.process.poll() is None:
                self.send("\x15")
                self.send("\x03", 0.5)
                self.send("\x03", 0.5)
                self.process.wait(timeout=20)
            result["exitCode"] = self.process.returncode
        except Exception as error:  # noqa: BLE001 - recorded
            result["error"] = str(error)
        try:
            os.killpg(self.process.pid, signal.SIGKILL)
            result["killedGroup"] = True
        except ProcessLookupError:
            result["killedGroup"] = False
        (RUN / f"terminal-{label}.txt").write_text(self.screen() if self.sidecar else plain(bytes(self.output)))
        (RUN / f"terminal-{label}.bytes").write_bytes(bytes(self.output))
        os.close(self.master)
        if self.sidecar:
            self.sidecar.stdin.close()
            self.sidecar.wait(timeout=10)
        report.setdefault("cleanup", []).append(result)
        persist()


def plain(data):
    return re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", re.sub(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", b"", data)).decode("utf-8", "replace")


def composer_line(screen):
    """The prompt editor's first line (inside the Build box)."""
    lines = screen.split("\n")
    for index, line in enumerate(lines):
        # Classic frames are rounded; the default retro look (specs/tui-retro-look.md) is double-line.
        if "Build" in line and ("╭" in line or "╔" in line) and index + 1 < len(lines):
            return lines[index + 1].strip("│║ ").strip()
    return ""


def turn_count():
    with lock:
        return sum(1 for request in requests if request["turn"])


terms = []


def screen_reader_phase(env, workspace):
    # ---- Row 1652: screen-reader mode -------------------------------------------------------
    sr = Term([NODE, str(CLI), "--screen-reader", "--mode", "build"], env, workspace, sidecar=False)
    terms.append(sr)
    sr.wait(lambda s: "Ready." in s, "screen-reader ready")
    sr.send("APPROVAL-ME write a file\r", 0.5)
    sr.wait(lambda s: "Type a number and press Enter." in s, "numbered approval")
    sr.send("3\r", 0.5)
    sr.wait(lambda s: "Done." in s or "Failed" in s, "turn end")
    sr.send("/exit\r", 0.5)
    sr.process.wait(timeout=20)
    sr.pump(0.5)
    linear = bytes(sr.output)
    (RUN / "terminal-screen-reader.bytes").write_bytes(linear)
    report["screenReaderEscapes"] = sorted({m.group().decode("latin-1") for m in re.finditer(rb"\x1b[^a-zA-Z]{0,24}[a-zA-Z~]", linear)})
    text = linear.decode("utf-8", "replace")
    boxes = re.findall(r"[─-╿▀-▟⠀-⣿]", text)
    assert not boxes, f"box drawing in screen-reader output: {boxes[:5]}"
    assert b"\x1b" not in linear, "no escape sequences"
    for line in ["Working.", "Waiting for your approval.", "Approval needed for Write", "1. Allow once", "3. Deny", "Deny."]:
        assert line in text, line
    assert not (RUN / "refused-write.txt").exists()
    ok("1652 screen-reader mode: plain lines, numbered approval answered by number, no escapes or box drawing")
    sr.close("screen-reader")


def classic_phase():
    # ---- Full-screen TUI rows -------------------------------------------------------------
    home, workspace, env = make_home("tui-home")
    tui = Term([NODE, str(CLI), "--mode", "build"], env, workspace)
    terms.append(tui)
    tui.wait(lambda s: "Type a prompt" in s, "startup")

    # Row 1649: Ctrl-C keeps the cleared draft; Up brings it back before history.
    tui.send("draft to clear and restore")
    tui.wait(lambda s: "draft to clear and restore" in composer_line(s), "typed")
    tui.send("\x03", 0.5)
    tui.wait(lambda s: "draft to clear and restore" not in composer_line(s), "cleared")
    tui.send("\x1b[A", 0.5)
    tui.wait(lambda s: "draft to clear and restore" in composer_line(s), "restored")
    ok("1649 Ctrl-C clears the draft and Up restores it")
    tui.send("\x15")

    # Row 1671: Ctrl-R searches earlier prompts; Enter inserts without sending.
    tui.send("alpha prompt for search")
    tui.send("\r", 0.5)
    tui.wait(lambda s: "FIXTURE_REPLY" in s, "first reply")
    sent = turn_count()
    tui.send("\x12", 0.5)
    tui.wait(lambda s: "Search prompt history" in s, "history bar")
    tui.send("alpha")
    tui.wait(lambda s: "history: alpha" in s, "query")
    tui.send("\r", 0.5)
    screen = tui.wait(lambda s: "Search prompt history" not in s and "alpha prompt for search" in composer_line(s), "inserted")
    assert turn_count() == sent, "Enter in the history bar does not send"
    ok("1671 Ctrl-R finds the earlier prompt and Enter inserts it unsent")
    tui.send("\x15")

    # Row 1663: the leader panel lists bindings and closes on Escape.
    tui.send("\x18", 0.5)
    screen = tui.wait(lambda s: "Leader ctrl+x" in s and "Toggle raw scrollback" in s, "leader panel")
    tui.send("z", 0.4)
    tui.wait(lambda s: "No command on z." in s, "unlisted key")
    tui.send("\x1b", 0.6)
    tui.wait(lambda s: "Leader ctrl+x" not in s, "leader closed")
    ok("1663 Ctrl-X opens the leader hint panel, an unlisted key keeps it open, Esc closes it")

    # Row 1669: raw scrollback shows the exact model text; mouse reporting is turned off.
    tui.send("MARKDOWN-ME please")
    tui.send("\r", 0.5)
    tui.wait(lambda s: "const answer = 42;" in s, "markdown reply")
    formatted = tui.screen()
    assert "```ts" not in formatted
    mark = len(tui.output)
    tui.send("\x18", 0.5)
    tui.wait(lambda s: "Leader ctrl+x" in s, "leader for raw")
    tui.send("r", 0.8)
    raw_screen = tui.wait(lambda s: "```ts" in s, "raw mode")
    raw_bytes = bytes(tui.output[mark:])
    for line in MARKDOWN.split("\n"):
        if line:
            assert line in raw_screen, f"raw line {line!r}"
    mouse_off = b"\x1b[?1000l" in raw_bytes or b"\x1b[?1002l" in raw_bytes or b"\x1b[?1003l" in raw_bytes
    assert mouse_off, "mouse reporting turned off"
    tui.send("\x18", 0.5)
    tui.wait(lambda s: "Leader ctrl+x" in s, "leader back")
    tui.send("r", 0.8)
    tui.wait(lambda s: "```ts" not in s and "const answer = 42;" in s, "formatted again")
    ok("1669 raw mode renders every line of the reply exactly, turns mouse reporting off, and toggles back", mouseOff=mouse_off)

    # Row 1651: /skill fxa,fxb loads both, in order; seven names are refused.
    before = turn_count()
    tui.send("/skill fxa,fxb fix the bug")
    tui.send("\r", 0.5)
    tui.wait(lambda s: turn_count() > before and "FIXTURE_REPLY" in s, "skill turn", 60)
    with lock:
        skill_prompt = next(request["user"] for request in reversed(requests) if request["turn"] and "fxa" in request["user"])
    assert re.search(r"`fxa`.*`fxb`", skill_prompt, re.S), skill_prompt
    tui.send("/skill a,b,c,d,e,f,g go")
    tui.send("\r", 0.8)
    tui.wait(lambda s: "At most six skills" in s, "seven refused")
    ok("1651 /skill fxa,fxb sends one turn loading both in order; seven are refused")

    # Row 1663 conflict and row 1670 pet.
    tui.send("/leader key ctrl+f")
    tui.send("\r", 0.8)
    tui.wait(lambda s: "already bound to searchTranscript" in s, "leader conflict")
    tui.send("/pets pip")
    tui.send("\r", 0.8)
    tui.wait(lambda s: "[o_o]" in s, "pet shown")
    ok("1663 a conflicting leader key is refused; 1670 /pets pip draws the footer pet")
    saved = json.loads((home / ".orvlet/cli/tui.json").read_text())
    assert saved.get("pet") == {"name": "pip"}, saved
    tui.close("tui")

    screen_reader_phase(env, workspace)

    # ---- Row 1685: remote dictation through the Mac's server --------------------------------
    mac_home, _mac_workspace, mac_env = make_home("mac-home")
    helper = mac_home / "orvlet-voice"
    helper.write_text(f"#!/bin/sh\nexec \"{NODE}\" \"{FAKE_HELPER}\" \"$@\"\n")
    helper.chmod(0o755)
    (mac_home / ".orvlet/cli/voice.json").write_text(json.dumps({"version": 1, "enabled": True}))
    mac_env = {**mac_env, "ORVLET_VOICE_HELPER": str(helper), "FAKE_VOICE_LOG": str(mac_home / "helper.log"),
               "FAKE_VOICE_SCRIPT": json.dumps({"sessions": [{"partials": ["remote", "remote words"], "final": "remote words", "intervalMs": 40}]})}
    import socket
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    mic_port = probe.getsockname()[1]
    probe.close()
    serve = Term([NODE, str(CLI), "voice", "serve", "--port", str(mic_port)], mac_env, mac_home, sidecar=False)
    terms.append(serve)
    serve.wait(lambda s: "Token" in s and "listening on 127.0.0.1" in s, "serve started")
    token = re.search(r"remote host\): ([A-Za-z0-9_-]{16,128})", plain(bytes(serve.output))).group(1)
    remote_home, remote_workspace, remote_env = make_home("remote-home")
    (remote_home / ".orvlet/cli/voice.json").write_text(json.dumps({"version": 1, "enabled": True}))
    connect = subprocess.run([NODE, str(CLI), "voice", "remote-connect", "--port", str(mic_port)], input=token + "\n", text=True, capture_output=True, env=remote_env, cwd=remote_home, timeout=60)
    assert connect.returncode == 0, connect.stderr
    assert oct((remote_home / ".orvlet/cli/remote-mic.json").stat().st_mode & 0o777) == "0o600"
    remote = Term([NODE, str(CLI), "--mode", "build"], remote_env, remote_workspace)
    terms.append(remote)
    remote.wait(lambda s: "Type a prompt" in s, "remote startup")
    remote.send("/voice")
    remote.send("\r", 0.5)
    remote.wait(lambda s: "remote words" in composer_line(s), "dictated into the draft", 60)
    starts = (mac_home / "helper.log").read_text().count('"method":"start"')
    ok("1685 a second CLI (own HOME, no helper) dictates through the Mac's loopback server; text lands in the draft", helperStarts=starts)
    remote.close("remote")
    # The PTY is not the server's controlling terminal (new session), so Ctrl-C is sent as SIGINT.
    os.killpg(serve.process.pid, signal.SIGINT)
    serve.process.wait(timeout=20)
    serve.pump(0.3)
    report["serveExitCode"] = serve.process.returncode
    closed = socket.socket()
    try:
        closed.connect(("127.0.0.1", mic_port))
        listening_after_exit = True
    except OSError:
        listening_after_exit = False
    finally:
        closed.close()
    assert not listening_after_exit, "the server stopped listening when it exited"
    ok("1685 the Mac's server exits on Ctrl-C (SIGINT) and nothing listens afterwards", exitCode=serve.process.returncode)
    serve.close("serve")


# ---- Row 1670: the footer pet during real turns -----------------------------------------------
PIP = {"idle": ["[o_o]"], "running": ["[o_o] .", "[o_o] ..", "[o_o] ...", "[-_o] ..."], "input": ["[o_o]?"], "done": ["[^_^]!"]}
GREEN = "\u001b[32m"
CUSTOM_SPRITE = {"version": 1, "name": "Fixture bug", "frames": {
    "idle": [f"{GREEN}<*_*>\u001b[0m"],
    "running": [f"{GREEN}<*_*>\u001b[0m ~", f"{GREEN}<*_*>\u001b[0m ~~", f"{GREEN}<*_*>\u001b[0m ~~~"],
    "input": ["\u001b[33m<*_*> ??\u001b[0m"],
    "done": ["\u001b[92m<^_^> ok\u001b[0m"]}}
CUSTOM = {"idle": ["<*_*>"], "running": ["<*_*> ~", "<*_*> ~~", "<*_*> ~~~"], "input": ["<*_*> ??"], "done": ["<^_^> ok"]}
pet_captures = []


def all_frames(sprite):
    return [frame for frames in sprite.values() for frame in frames]


ANY_PET = all_frames(PIP) + all_frames(CUSTOM)


def footer_pet(screen, candidates):
    """The pet frame drawn in one of the last non-empty screen rows (the footer status row, where the
    frame stands alone: whitespace before it, two spaces or the line end after it), or None."""
    lines = [line.rstrip() for line in screen.split("\n") if line.strip()][-12:]
    ordered = sorted(candidates, key=len, reverse=True)
    for line in reversed(lines):
        for candidate in ordered:
            if re.search(r"(?<!\S)" + re.escape(candidate) + r"(?=\s{2,}|$)", line):
                return candidate
    return None


def flat(text):
    """Screen text without whitespace, box-drawing characters and the transcript scrollbar column
    (block elements and its arrows), so wrapped messages still match."""
    return re.sub(r"[\s│╭╮╰╯─┌┐└┘║╔╗╚╝═╡╞\u2580-\u259f\u25b2\u25bc]", "", text)


def capture(term, label, frame, **details):
    screen = term.screen()
    index = len(pet_captures) + 1
    name = f"pet-{index:02d}-{label}"
    start = getattr(term, "capture_offset", 0)
    (RUN / f"{name}.txt").write_text(screen)
    (RUN / f"{name}.bytes").write_bytes(bytes(term.output[start:]))
    term.capture_offset = len(term.output)
    entry = {"capture": name, "frame": frame, "monotonic": round(time.monotonic(), 3), "byteRange": [start, len(term.output)], **details}
    pet_captures.append(entry)
    report["petCaptures"] = pet_captures
    persist()
    return entry


def sample(term, candidates, seconds, step=0.1):
    """(seconds since start, frame) every ~step seconds while the PTY output is pumped."""
    samples, start = [], time.monotonic()
    while time.monotonic() - start < seconds:
        term.pump(step)
        samples.append((round(time.monotonic() - start, 3), footer_pet(term.screen(), candidates)))
    return samples


def changes(samples):
    """Times at which the drawn frame changed, with the frame before and after."""
    result, previous = [], None
    for at, frame in samples:
        if frame is not None and previous is not None and frame != previous:
            result.append({"at": at, "from": previous, "to": frame})
        if frame is not None:
            previous = frame
    return result


def write_tui(home, **extra):
    (home / ".orvlet/cli/tui.json").write_text(json.dumps({"version": 1, "markdownGraphics": {"mode": "off"}, "notifications": {"method": "off"}, **extra}))


def approval_turn(term, sprite, prompt, label, animated):
    """One SLOW-ME APPROVAL-ME turn: running (sampled), input while the approval waits, done, idle."""
    before = turn_count()
    term.capture_offset = len(term.output)
    term.send(prompt)
    term.send("\r", 0.2)
    term.wait(lambda s: footer_pet(s, sprite["running"]) is not None, f"{label} running sprite", 30)
    samples = sample(term, all_frames(sprite), 2.0)
    running = [frame for _at, frame in samples if frame is not None]
    assert running and all(frame in sprite["running"] for frame in running), samples
    seen = changes(samples)
    if animated:
        assert len(set(running)) >= 2, f"at least two running frames: {samples}"
        intervals = [round(b["at"] - a["at"], 3) for a, b in zip(seen, seen[1:])]
        assert intervals and all(0.25 <= value <= 0.65 for value in intervals), f"frame intervals {intervals}"
    else:
        intervals = []
        assert set(running) == {sprite["running"][0]} and not seen, f"reduced motion keeps the first frame: {samples}"
        assert samples[-1][0] - samples[0][0] >= 1.2
    report.setdefault("petRuns", {})[label] = {"samples": samples, "frameChanges": seen, "frameIntervalsSeconds": intervals,
        "distinctRunningFrames": sorted(set(running)), "sampleSpanSeconds": round(samples[-1][0] - samples[0][0], 3)}
    persist()
    # Screens of the running sprite: two captures more than 400 ms apart.
    capture(term, f"{label}-running-a", footer_pet(term.screen(), all_frames(sprite)))
    term.pump(0.45)
    capture(term, f"{label}-running-b", footer_pet(term.screen(), all_frames(sprite)), afterSeconds=0.45)
    term.wait(lambda s: footer_pet(s, all_frames(sprite)) == sprite["input"][0] and "Allow once" in s, f"{label} input sprite", 30)
    capture(term, f"{label}-input", sprite["input"][0], approvalOnScreen=True)
    term.send("\x1b", 0.3)  # Esc denies the approval; the turn continues and finishes.
    screen = term.wait(lambda s: footer_pet(s, all_frames(sprite)) == sprite["done"][0], f"{label} done sprite", 30)
    done_at = time.monotonic()
    with lock:
        finished = max(request["at"] for request in requests if request["turn"])
    capture(term, f"{label}-done", sprite["done"][0], secondsAfterLastProviderRequest=round(time.time() - finished, 3))
    assert "FIXTURE_REPLY" in screen
    timeline = []
    while time.monotonic() - done_at < 15:
        term.pump(0.25)
        frame = footer_pet(term.screen(), all_frames(sprite))
        timeline.append((round(time.monotonic() - done_at, 3), frame))
        if frame == sprite["idle"][0]:
            break
    idle_after = timeline[-1][0]
    assert timeline[-1][1] == sprite["idle"][0], timeline
    assert all(frame == sprite["done"][0] for _at, frame in timeline[:-1]), timeline
    assert 6.5 <= idle_after <= 9.5, f"idle {idle_after} s after done was first seen"
    capture(term, f"{label}-idle", sprite["idle"][0], secondsAfterDone=idle_after)
    report["petRuns"][label].update({"doneToIdleSeconds": idle_after, "providerTurns": turn_count() - before})
    persist()
    assert not (RUN / "refused-write.txt").exists()


def pet_phase():
    home, workspace, env = make_home("pet-home")
    sprites = home / "sprites"
    sprites.mkdir()
    write_tui(home)
    tui = Term([NODE, str(CLI), "--mode", "build"], env, workspace)
    terms.append(tui)
    tui.wait(lambda s: "Type a prompt" in s, "pet startup")
    tui.send("/pets pip")
    tui.send("\r", 0.8)
    tui.wait(lambda s: footer_pet(s, all_frames(PIP)) == "[o_o]", "pip idle")
    assert json.loads((home / ".orvlet/cli/tui.json").read_text()).get("pet") == {"name": "pip"}
    capture(tui, "pip-idle", "[o_o]")
    approval_turn(tui, PIP, "SLOW-ME APPROVAL-ME write a file", "pip", animated=True)
    ok("1670 pip: running frames advance about every 400 ms, input while the approval waits, done after the turn, idle about 8 s later",
       **{k: report["petRuns"]["pip"][k] for k in ("distinctRunningFrames", "frameIntervalsSeconds", "doneToIdleSeconds")})

    # Custom sprite through /pets custom <absolute path>.
    good = sprites / "bug.json"
    good.write_text(json.dumps(CUSTOM_SPRITE))
    assert good.stat().st_size < 8192
    tui.capture_offset = len(tui.output)
    tui.send(f"/pets custom {good}")
    tui.send("\r", 0.8)
    tui.wait(lambda s: "Footer pet: Fixture bug." in s and footer_pet(s, ANY_PET) == "<*_*>", "custom idle")
    # ANSI 32 maps to #0dbc79; under TERM=xterm-256color the renderer emits its nearest 256-colour
    # index (38;5;36) rather than 24-bit colour, so either form counts as the sprite's green.
    custom_bytes = bytes(tui.output[tui.capture_offset:])
    green_match = re.search(rb"\x1b\[38;(?:2;13;188;121|5;36)m(?:\x1b\[[0-9;]*m)*<\*_\*>", custom_bytes)
    green = green_match.group(0).decode("latin-1") if green_match else None
    capture(tui, "custom-idle", "<*_*>", greenSgrBeforeFrame=green)
    assert green, "the custom frame is drawn in the sprite's ANSI green (#0dbc79 or its 256-colour index 36)"
    saved = json.loads((home / ".orvlet/cli/tui.json").read_text())
    assert saved.get("pet") == {"name": "custom", "spritePath": str(good)}, saved
    tui.send("SLOW-ME custom pet turn")
    tui.send("\r", 0.2)
    tui.wait(lambda s: footer_pet(s, CUSTOM["running"]) is not None, "custom running", 30)
    samples = sample(tui, all_frames(CUSTOM), 2.0)
    custom_running = sorted({frame for _at, frame in samples if frame in CUSTOM["running"]})
    assert len(custom_running) >= 2, samples
    capture(tui, "custom-running", footer_pet(tui.screen(), ANY_PET), distinctRunningFrames=custom_running)
    tui.wait(lambda s: footer_pet(s, ANY_PET) == "<^_^> ok", "custom done", 30)
    capture(tui, "custom-done", "<^_^> ok")
    report["customSprite"] = {"path": str(good), "bytes": good.stat().st_size, "savedPet": saved["pet"], "runningSamples": samples}
    ok("1670 /pets custom <path> loads a valid sprite file: custom idle, running and done frames, drawn in its colour; tui.json saves {name: custom, spritePath}",
       distinctRunningFrames=custom_running, greenSgrBeforeFrame=green)

    # Invalid files through the command: reported, nothing saved, the current pet stays.
    bad_escape = sprites / "bad-escape.json"
    bad_escape.write_text(json.dumps({"version": 1, "name": "Bad", "frames": {"idle": ["\u001b[2J<*_*>"]}}))
    too_big = sprites / "too-big.json"
    too_big.write_text(json.dumps({"version": 1, "name": "Big", "frames": {"idle": ["<*_*>"]}, "padding": "x" * 9000}))
    assert too_big.stat().st_size > 8192
    invalid = [(bad_escape, "idle: only ANSI colour (SGR) escape sequences are allowed"), (too_big, "the file is larger than 8 KiB")]
    command_messages = {}
    for path, problem in invalid:
        message = f"Pet sprite {path}: {problem}. Nothing was saved."
        tui.send(f"/pets custom {path}")
        tui.send("\r", 0.8)
        tui.wait(lambda s, m=message: flat(m) in flat(s), f"refused {path.name}")
        assert json.loads((home / ".orvlet/cli/tui.json").read_text()).get("pet") == {"name": "custom", "spritePath": str(good)}
        command_messages[path.name] = message
        capture(tui, f"command-refused-{path.stem}", footer_pet(tui.screen(), ANY_PET), message=message)
    ok("1670 /pets custom refuses a sprite with another escape sequence and one over 8 KiB; nothing is saved", messages=command_messages)
    tui.close("pet-pip-custom")

    # Invalid files at startup: 'Pet sprite ...: ...; the pet is off.' and no pet is drawn.
    startup_messages = {}
    for path, problem in invalid:
        write_tui(home, pet={"name": "custom", "spritePath": str(path)})
        message = f"Pet sprite {path}: {problem}; the pet is off."
        start = Term([NODE, str(CLI), "--mode", "build"], env, workspace)
        terms.append(start)
        start.wait(lambda s, m=message: "Type a prompt" in s and flat(m) in flat(s), f"startup problem {path.name}")
        start.pump(1.0)
        screen = start.screen()
        assert footer_pet(screen, ANY_PET) is None and "<*_*>" not in screen and "[o_o]" not in screen, "no pet is drawn"
        capture(start, f"startup-invalid-{path.stem}", None, message=message)
        startup_messages[path.name] = message
        start.close(f"pet-startup-{path.stem}")
    ok("1670 an invalid custom sprite at startup is reported ('...; the pet is off.') and no pet is drawn", messages=startup_messages)

    # Reduced motion: the first frame of each state, no 400 ms frame changes.
    write_tui(home, reducedMotion=True, pet={"name": "pip"})
    still = Term([NODE, str(CLI), "--mode", "build"], env, workspace)
    terms.append(still)
    still.wait(lambda s: "Type a prompt" in s and footer_pet(s, all_frames(PIP)) == "[o_o]", "reduced-motion idle")
    approval_turn(still, PIP, "SLOW-ME APPROVAL-ME reduced motion turn", "reduced-motion", animated=False)
    ok("1670 reducedMotion true: the running frame stays the first frame; the input, done and idle states still show",
       sampleSpanSeconds=report["petRuns"]["reduced-motion"]["sampleSpanSeconds"])

    # The pet is hidden below 72 columns.
    widths = {}
    for cols in (71, 72, 70, 100):
        still.resize(cols, 40)
        still.pump(1.0)
        frame = footer_pet(still.screen(), all_frames(PIP))
        widths[cols] = frame
        capture(still, f"width-{cols}", frame, columns=cols)
    assert widths[71] is None and widths[70] is None and widths[72] == "[o_o]" and widths[100] == "[o_o]", widths
    ok("1670 the footer pet is hidden below 72 columns and is drawn again at 72 and wider", widths={str(k): v for k, v in widths.items()})
    still.close("pet-reduced-motion")


try:
    if PHASE == "screen-reader":
        report["rows"] = [1652]
        _, workspace, env = make_home("reader-home")
        screen_reader_phase(env, workspace)
    else:
        if PHASE == "all":
            classic_phase()
        pet_phase()
    report["passed"] = True
except Exception as error:  # noqa: BLE001 - recorded for review
    report["error"] = f"{type(error).__name__}: {error}"
finally:
    for term in terms:
        try:
            if term.process.poll() is None:
                os.killpg(term.process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    server.shutdown()
    persist()
    print(json.dumps({"passed": report["passed"], "checks": len(report["checks"]), "error": report.get("error")}))
