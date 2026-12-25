"""Row 1669 closeout: raw scrollback copied with a real terminal emulator's own selection.

The stock built CLI (apps/orvlet-cli/packages/cli/dist/orvlet.cjs) runs in a private PTY behind the
scripted keyless loopback provider of tui-v508-pty.py. Its output is rendered by a full @xterm/xterm
Terminal (DOM renderer, clipboard addon) in one isolated Electron window (xterm-selection-host.cjs);
typed keys go through that terminal (term.input -> onData -> PTY), and so do the terminal's answers
to the TUI's queries. The reply is selected with real Chromium mouse-drag events and copied through
xterm.js's own copy handler, then compared byte for byte with the scripted model text.

argv: node electron repo run-dir. Disposable HOME and Electron profile under run-dir; nothing outside
it is touched. The system clipboard is never read or written."""
import base64
import fcntl
import json
import os
from pathlib import Path
import pty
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
ELECTRON = sys.argv[2]
REPO = Path(sys.argv[3]).resolve()
RUN = Path(sys.argv[4]).resolve()
RUN.mkdir(parents=True, exist_ok=False)
CLI = REPO / "apps/orvlet-cli/packages/cli/dist/orvlet.cjs"
HOST = REPO / "apps/orvlet-cli/packages/cli/test/fixtures/xterm-selection-host.cjs"
COLS, ROWS = 100, 50
MARKDOWN = "Plan:\n\n```ts\nconst answer = 42;\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |"
LONG = "Long: " + " ".join(f"word{i:02d}" for i in range(40)) + " end."
report = {"row": 1669, "mode": "STOCK_BUILT_CLI_PTY_IN_XTERMJS_ELECTRON", "terminal": {"cols": COLS, "rows": ROWS},
          "emulator": "@xterm/xterm 5.5.0 (DOM renderer) + @xterm/addon-clipboard 0.2.0 in Electron 41.0.3 Chromium",
          "modelText": {"markdown": MARKDOWN, "long": LONG, "longLength": len(LONG)}, "checks": [], "passed": False}
requests = []
lock = threading.Lock()


def persist():
    (RUN / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    (RUN / "provider-requests.json").write_text(json.dumps(requests, indent=2) + "\n")


def check(name, passed, **details):
    report["checks"].append({"name": name, "passed": bool(passed), **details})
    persist()
    print("PASS" if passed else "FAIL", name, flush=True)
    return passed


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
        texts = []
        for message in body.get("messages", []):
            if message.get("role") == "user":
                content = message.get("content", "")
                texts.append("".join(p.get("text", "") for p in content if p.get("type") == "text") if isinstance(content, list) else str(content))
        last_user = texts[-1] if texts else ""
        is_turn = bool(body.get("tools"))
        with lock:
            requests.append({"turn": is_turn, "user": last_user[:2000]})
        if is_turn and "MARKDOWN-ME" in last_user:
            content = MARKDOWN
        elif is_turn and "LONG-ME" in last_user:
            content = LONG
        else:
            content = "FIXTURE_REPLY" if is_turn else "Fixture title"
        delta = {"role": "assistant", "content": content}
        base = {"id": "v508x", "created": 1, "model": "fixture-model"}
        self.send_response(200)
        self.send_header("content-type", "text/event-stream" if body.get("stream") else "application/json")
        self.end_headers()
        try:
            if body.get("stream"):
                for d, f in [(delta, None), ({}, "stop")]:
                    self.wfile.write(("data: " + json.dumps({**base, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": d, "finish_reason": f}]}) + "\n\n").encode())
                self.wfile.write(b"data: [DONE]\n\n")
            else:
                self.wfile.write(json.dumps({**base, "object": "chat.completion", "choices": [{"index": 0, "message": delta, "finish_reason": "stop"}], "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}).encode())
        except (BrokenPipeError, ConnectionResetError):
            pass


server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
threading.Thread(target=server.serve_forever, daemon=True).start()
PORT = server.server_address[1]

home = RUN / "home"
workspace = home / "project"
for directory in [home / ".orvlet/v2", home / ".orvlet/cli", workspace, home / "tmp", RUN / "electron-profile"]:
    directory.mkdir(parents=True, exist_ok=True)
personal = home / ".orvlet/v2/provider_config.json"
personal.write_text(json.dumps({"schemaVersion": 1, "config": {
    "providerConfigRules": {"providerRules": [{"providerId": "fixture", "templateId": "local-openai-compatible", "providerName": "Fixture", "enabled": True,
        "config": {"group": "standard-personal", "access": {"type": "api-key"}, "api": {"type": "openai-chat-completions", "baseUrl": f"http://127.0.0.1:{PORT}/v1"}, "personalModelIds": ["fixture-model"]}}]},
    "modelConfigRules": {"providerModelRules": [], "manualProviderModelRules": []},
    "defaultModelSelection": {"providerId": "fixture", "modelId": "fixture-model"}}}))
(home / ".orvlet/v2/setting.json").write_text(json.dumps({"memoryEnabled": False}))
(home / ".orvlet/cli/tui.json").write_text(json.dumps({"version": 1, "markdownGraphics": {"mode": "off"}, "notifications": {"method": "off"}}))
base_env = {"PATH": f"{Path(NODE).parent}:/usr/bin:/bin", "HOME": str(home), "USERPROFILE": str(home), "ZDOTDIR": str(home),
            "TMPDIR": str(home / "tmp"), "XDG_CONFIG_HOME": str(home / "config"), "XDG_DATA_HOME": str(home / "data"), "XDG_CACHE_HOME": str(home / "cache"),
            "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8"}
cli_env = {**base_env, "ORVLET_DATA_BASE_DIR": str(home), "ORVLET_STORAGE_DIR": str(home / ".orvlet"), "ORVLET_SESSION_DB_PATH": str(home / ".orvlet/sessions.db"),
           "ORVLET_BUILTIN_PROVIDER_CONFIG_FILE": str(REPO / "config/provider/orvlet-builtin.json"), "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE": str(personal),
           "ORVLET_MCP_BRIDGE_FILE": str(home / "no-bridge/bridge.json"), "ORVLET_ENV": "test", "ORVLET_TEST_KEYCHAIN_DIR": str(home / "test-keychain"),
           "ORVLET_HERDR_REPORT": "off", "ORVLET_VOICE_HELPER": str(home / "no-helper"), "TERM": "xterm-256color", "COLORTERM": "truecolor"}
host_env = {**base_env, "XSEL_COLS": str(COLS), "XSEL_ROWS": str(ROWS), "XSEL_REPO": str(REPO), "XSEL_USER_DATA": str(RUN / "electron-profile"),
            "ELECTRON_DISABLE_SECURITY_WARNINGS": "1"}


class Emulator:
    """The Electron/xterm.js host plus the CLI in a PTY, wired like a terminal window."""

    def __init__(self):
        self.output = bytearray()
        self.replies = {}
        self.cond = threading.Condition()
        self.next_id = 0
        self.ready = threading.Event()
        self.host = subprocess.Popen([ELECTRON, str(HOST)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(RUN / "electron-stderr.txt", "wb"),
                                     env=host_env, cwd=RUN, start_new_session=True)
        self.write_lock = threading.Lock()
        self.master = None
        threading.Thread(target=self._read_host, daemon=True).start()
        if not self.ready.wait(60):
            raise AssertionError("xterm host did not start")
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        self.process = subprocess.Popen([NODE, str(CLI), "--mode", "build"], stdin=slave, stdout=slave, stderr=slave, cwd=workspace, env=cli_env, start_new_session=True)
        os.close(slave)
        self.to_pty = bytearray()
        threading.Thread(target=self._pump_pty, daemon=True).start()

    def _send_host(self, message):
        with self.write_lock:
            self.host.stdin.write((json.dumps(message) + "\n").encode())
            self.host.stdin.flush()

    def _read_host(self):
        for raw in self.host.stdout:
            line = raw.decode("utf-8", "replace").rstrip("\n")
            if line == "@@READY":
                self.ready.set()
            elif line.startswith("@@D "):
                data = base64.b64decode(line[4:])
                if self.master is not None:
                    os.write(self.master, data)
            elif line.startswith("@@R "):
                reply = json.loads(line[4:])
                with self.cond:
                    self.replies[reply["id"]] = reply
                    self.cond.notify_all()

    def _pump_pty(self):
        while True:
            try:
                ready = select.select([self.master], [], [], 0.05)[0]
            except (OSError, ValueError):
                return
            if not ready:
                continue
            try:
                chunk = os.read(self.master, 65536)
            except OSError:
                return
            if not chunk:
                return
            self.output.extend(chunk)
            self._send_host({"op": "write", "b64": base64.b64encode(chunk).decode()})

    def call(self, message, timeout=30):
        with self.cond:
            self.next_id += 1
            ident = self.next_id
        self._send_host({**message, "id": ident})
        deadline = time.monotonic() + timeout
        with self.cond:
            while ident not in self.replies:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise AssertionError(f"host timeout for {message.get('op')}")
                self.cond.wait(remaining)
            reply = self.replies.pop(ident)
        if "error" in reply:
            raise AssertionError(f"host error: {reply['error']}")
        return reply.get("result")

    def js(self, expr):
        return self.call({"op": "eval", "expr": expr})

    def screen(self):
        return self.js("fx.screen()")

    def type(self, text, settle=0.3):
        self.js(f"fx.input({json.dumps(text)})")
        time.sleep(settle)

    def wait(self, predicate, label, timeout=60):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            screen = self.screen()
            if predicate(screen):
                time.sleep(0.4)
                return self.screen()
            if self.process.poll() is not None:
                raise AssertionError(f"CLI exited {self.process.returncode} before {label}:\n{screen[-3000:]}")
            time.sleep(0.15)
        raise AssertionError(f"timed out waiting for {label}:\n{self.screen()[-3000:]}")


def find_rows(viewport, first, last):
    """Viewport rows of the last block that starts with `first` and ends with `last`."""
    rows = viewport["rows"]
    starts = [r for r in rows if r["text"].lstrip().startswith(first)]
    if not starts:
        raise AssertionError(f"no row starts with {first!r}")
    start = starts[-1]
    end = next(r for r in rows[start["row"]:] if r["text"].rstrip().endswith(last))
    return start, end


def select_block(emu, start_row, end_row, start_col, end_col_exclusive):
    emu.js("fx.clearSelection()")
    drag = emu.call({"op": "drag", "from": [start_col, start_row], "to": [end_col_exclusive, end_row]})
    selection = emu.js("fx.selection()")
    copied = emu.js("fx.copy()")
    return drag, selection, copied


emu = None
try:
    emu = Emulator()
    report["renderer"] = emu.js("fx.renderer()")
    emu.wait(lambda s: "Type a prompt" in s, "startup")
    report["modesFormattedAtStart"] = emu.js("fx.modes()")

    emu.type("MARKDOWN-ME please")
    emu.type("\r", 0.6)
    emu.wait(lambda s: "const answer = 42;" in s, "markdown reply")
    emu.type("LONG-ME please")
    emu.type("\r", 0.6)
    emu.wait(lambda s: "word39" in s, "long reply")
    formatted = emu.screen()
    (RUN / "screen-formatted.txt").write_text(formatted)
    check("formatted view hides the Markdown source", "```ts" not in formatted and "| - | - |" not in formatted)

    # Contrast: in the formatted view the TUI has mouse reporting on, so a drag goes to the TUI and
    # xterm.js makes no selection of its own.
    modes_before = emu.js("fx.modes()")
    viewport = emu.js("fx.viewport()")
    answer_row = next(r for r in reversed(viewport["rows"]) if "const answer = 42;" in r["text"])
    emu.js("fx.clearSelection()")
    emu.call({"op": "drag", "from": [0, answer_row["row"]], "to": [COLS - 1, answer_row["row"]]})
    formatted_selection = emu.js("fx.selection()")
    report["formattedDrag"] = {"modes": modes_before, "row": answer_row, "xtermSelection": formatted_selection, "osc52": emu.js("fx.osc52()")}
    check("formatted view: mouse reporting is on and a drag makes no xterm.js selection",
          modes_before["mouseTrackingMode"] != "none" and not formatted_selection["has"], mouseTrackingMode=modes_before["mouseTrackingMode"])
    emu.type("\x1b", 0.4)

    # Raw mode through the leader key: Ctrl-X then r.
    emu.type("\x18", 0.5)
    emu.wait(lambda s: "Leader ctrl+x" in s, "leader panel")
    emu.type("r", 0.8)
    raw_screen = emu.wait(lambda s: "```ts" in s and "| - | - |" in s, "raw mode")
    (RUN / "screen-raw.txt").write_text(raw_screen)
    modes_raw = emu.js("fx.modes()")
    report["bufferRaw"] = emu.js("fx.viewport().type")
    check("raw mode turns mouse reporting off in the emulator", modes_raw["mouseTrackingMode"] == "none", mouseTrackingMode=modes_raw["mouseTrackingMode"])

    viewport = emu.js("fx.viewport()")
    (RUN / "viewport-raw.json").write_text(json.dumps(viewport, indent=2) + "\n")
    start, end = find_rows(viewport, "Plan:", "| 1 | 2 |")
    start_col = start["text"].index("Plan:")
    end_col = end["text"].rindex("| 1 | 2 |") + len("| 1 | 2 |")
    drag, selection, copied = select_block(emu, start["row"], end["row"], start_col, end_col)
    expected = MARKDOWN.encode("utf-8")
    got_selection = selection["text"].encode("utf-8")
    got_copy = copied["text"].encode("utf-8")
    report["markdownCopy"] = {"rows": [start["row"], end["row"]], "startCol": start_col, "endColExclusive": end_col, "drag": drag,
                              "selectionPosition": selection["position"], "getSelection": selection["text"], "copyEvent": copied,
                              "expectedSha256": __import__("hashlib").sha256(expected).hexdigest(),
                              "getSelectionSha256": __import__("hashlib").sha256(got_selection).hexdigest(),
                              "copySha256": __import__("hashlib").sha256(got_copy).hexdigest(),
                              "expectedBytes": len(expected), "getSelectionBytes": len(got_selection), "copyBytes": len(got_copy)}
    (RUN / "copied-markdown.txt").write_bytes(got_copy)
    check("mouse-drag selection: term.getSelection() is byte-identical to the model text", got_selection == expected)
    check("xterm.js copy handler output is byte-identical to the model text", got_copy == expected and copied["defaultPrevented"])
    check("the copy contains the ```ts fence and the | - | - | separator as written", b"```ts\n" in got_copy and b"\n| - | - |\n" in got_copy)
    select_all = emu.js("fx.selectAll()")
    (RUN / "select-all-raw.txt").write_text(select_all)
    check("selectAll text contains the model text byte for byte", MARKDOWN in select_all)

    # The long line: wider than the terminal, so the screen wraps it.
    long_rows = [r for r in viewport["rows"] if "Long: word00" in r["text"]]
    long_start = long_rows[-1]
    # The rows the line occupies: the first row plus the soft-wrapped rows that continue it, or,
    # when the screen wrapped it with hard rows, up to the row that ends with "end.".
    long_end = long_start
    for r in viewport["rows"][long_start["row"] + 1:]:
        joined_so_far = "".join(x["text"].strip() for x in viewport["rows"][long_start["row"]:long_end["row"] + 1])
        if r["wrapped"] or (not joined_so_far.endswith("end.") and r["text"].strip()):
            long_end = r
        else:
            break
    long_start_col = long_start["text"].index("Long:")
    long_end_col = len(long_end["text"].rstrip())
    long_drag, long_selection, long_copied = select_block(emu, long_start["row"], long_end["row"], long_start_col, long_end_col)
    copied_long = long_copied["text"]
    (RUN / "copied-long.txt").write_text(copied_long)
    spanned = viewport["rows"][long_start["row"]:long_end["row"] + 1]
    report["longCopy"] = {"rows": [long_start["row"], long_end["row"]], "rowTexts": spanned, "getSelection": long_selection["text"], "copyEvent": long_copied,
                          "identical": copied_long == LONG, "copyWithoutNewlines": copied_long.replace("\n", ""),
                          "insertedNewlines": copied_long.count("\n"), "softWrappedRows": sum(1 for r in spanned[1:] if r["wrapped"])}
    report["longCopy"]["joinsToModelText"] = report["longCopy"]["copyWithoutNewlines"] == LONG
    check("a line wider than the terminal is copied byte-identical (xterm.js joins its soft-wrapped rows)",
          copied_long == LONG,
          identical=copied_long == LONG, insertedNewlines=copied_long.count("\n"), softWrappedRows=report["longCopy"]["softWrappedRows"])

    # Toggle back: the rendered form returns and mouse reporting comes back.
    emu.js("fx.clearSelection()")
    emu.type("\x18", 0.5)
    emu.wait(lambda s: "Leader ctrl+x" in s, "leader back")
    emu.type("r", 0.8)
    back = emu.wait(lambda s: "```ts" not in s and "| - | - |" not in s and "const answer = 42;" in s, "formatted again")
    (RUN / "screen-formatted-again.txt").write_text(back)
    modes_back = emu.js("fx.modes()")
    report["bufferBack"] = emu.js("fx.viewport().type")
    check("toggling back restores the rendered form and mouse reporting", modes_back["mouseTrackingMode"] != "none", mouseTrackingMode=modes_back["mouseTrackingMode"])
    report["osc52Writes"] = emu.js("fx.osc52()")
    report["passed"] = all(c["passed"] for c in report["checks"])
except Exception as error:  # noqa: BLE001 - recorded for review
    report["error"] = f"{type(error).__name__}: {error}"
finally:
    cleanup = {}
    if emu is not None:
        (RUN / "terminal.bytes").write_bytes(bytes(emu.output))
        if getattr(emu, "process", None) is not None:
            try:
                if emu.process.poll() is None:
                    emu.type("\x15", 0.2)
                    emu.type("\x03", 0.5)
                    emu.type("\x03", 0.5)
                    emu.process.wait(timeout=20)
                cleanup["cliExitCode"] = emu.process.returncode
            except Exception as error:  # noqa: BLE001
                cleanup["cliError"] = str(error)
            try:
                os.killpg(emu.process.pid, signal.SIGKILL)
                cleanup["cliGroupKilled"] = True
            except ProcessLookupError:
                cleanup["cliGroupKilled"] = False
        try:
            emu.call({"op": "quit"}, timeout=10)
        except Exception:  # noqa: BLE001
            pass
        try:
            emu.host.wait(timeout=15)
        except subprocess.TimeoutExpired:
            pass
        cleanup["electronExitCode"] = emu.host.returncode
        try:
            os.killpg(emu.host.pid, signal.SIGKILL)
            cleanup["electronGroupKilled"] = True
        except ProcessLookupError:
            cleanup["electronGroupKilled"] = False
    report["cleanup"] = cleanup
    server.shutdown()
    persist()
    print(json.dumps({"passed": report["passed"], "checks": len(report["checks"]), "failed": [c["name"] for c in report["checks"] if not c["passed"]], "error": report.get("error")}))
