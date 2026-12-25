"""Production CLI/runtime notification fixture; PTY focus reports are synthetic."""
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
CANDIDATE = Path(sys.argv[2]).resolve()
RUN = Path(sys.argv[3]).resolve()
RUN.mkdir(exist_ok=False)
HOME = RUN / "home"
WORKSPACE = RUN / "workspace"
for directory in [HOME / ".orvlet/v2", HOME / ".orvlet/cli", WORKSPACE, RUN / "tmp"]:
    directory.mkdir(parents=True, exist_ok=True)
report = {"rowId": 1002, "mode": "PURE_HEADLESS_PRODUCTION_CLI_PRIVATE_PTY",
          "nativeAcceptance": "NOT_RUN", "checks": [], "passed": False}
requests = []
pending = {}
lock = threading.Lock()


def persist():
    (RUN / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    (RUN / "provider-requests.json").write_text(json.dumps(requests, indent=2) + "\n")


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
        # Production reminders may follow the user's prompt after a tool result.
        # Select our exact synthetic marker, while leaving that real runtime behavior intact.
        texts = []
        for message in messages:
            if message.get("role") == "user":
                content = message.get("content", "")
                texts.append("".join(p.get("text", "") for p in content if p.get("type") == "text") if isinstance(content, list) else str(content))
        last_user = next((text for text in reversed(texts) if re.fullmatch(r"(?:unknown|focused|blurred|failure|held|after|approval|osc9|osc777|off|reload)_[a-z_]+", text)), texts[-1] if texts else "")
        is_turn = bool(body.get("tools"))
        with lock:
            index = len(requests)
            requests.append({"index": index, "user": last_user, "tools": [t.get("function", {}).get("name") for t in body.get("tools", [])],
                             "roles": [m.get("role") for m in messages], "authorizationPresent": "Authorization" in self.headers,
                             "lastTool": next((m.get("content") for m in reversed(messages) if m.get("role") == "tool"), None)})
        marker = str(last_user)
        if is_turn and marker.startswith("failure"):
            with lock:
                requests[index]["fixtureHTTPStatus"] = 400
            self.send_response(400)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": {"message": "ROW1002 deliberate fixture failure", "type": "invalid_request_error"}}).encode())
            return
        prompt_index = next((i for i in range(len(messages) - 1, -1, -1)
            if messages[i].get("role") == "user" and str(messages[i].get("content", "")) == last_user), -1)
        after_tool = any(m.get("role") == "tool" for m in messages[prompt_index + 1:])
        if is_turn and marker.startswith("approval") and not after_tool:
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "row1002_write_" + str(index), "type": "function",
                "function": {"name": "Write", "arguments": json.dumps({"file_path": str(WORKSPACE / "must-not-exist.txt"), "content": "Synthetic row1002 fixture\n"})}}]}
            finish = "tool_calls"
        else:
            delta = {"role": "assistant", "content": f"ROW1002_RESULT_{marker}" if is_turn else "Row1002 fixture title"}
            finish = "stop"
        if is_turn and marker.startswith("held"):
            gate = threading.Event()
            with lock:
                pending[marker] = gate
            gate.wait(timeout=20)
            with lock:
                pending.pop(marker, None)
        base = {"id": f"row1002_{index}", "created": 1, "model": "fixture-model"}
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


server = None
server_thread = None
master = None
slave = None
master2 = None
process = None
output = bytearray()
cleanup_started = False


def interrupted(signum, _frame):
    if not cleanup_started:
        raise RuntimeError(f"Fixture interrupted by signal {signum}; owned cleanup required")


signal.signal(signal.SIGTERM, interrupted)


def acquire():
    global server, server_thread, port, personal, prefs, env, master, slave, process
    server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    server.daemon_threads = False
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    port = server.server_address[1]
    personal = HOME / ".orvlet/v2/provider_config.json"
    personal.write_text(json.dumps({"schemaVersion": 1, "config": {
        "providerConfigRules": {"providerRules": [{"providerId": "fixture", "templateId": "local-openai-compatible", "providerName": "Row1002 fixture", "enabled": True,
            "config": {"group": "standard-personal", "access": {"type": "api-key"}, "api": {"type": "openai-chat-completions", "baseUrl": f"http://127.0.0.1:{port}/v1"}, "personalModelIds": ["fixture-model"]}}]},
        "modelConfigRules": {"providerModelRules": [], "manualProviderModelRules": []},
        "defaultModelSelection": {"providerId": "fixture", "modelId": "fixture-model"}}}))
    prefs = HOME / ".orvlet/cli/tui.json"
    prefs.write_text(json.dumps({"version": 1, "terminalTitle": [], "notifications": {"method": "bell", "when": "unfocused"}, "markdownGraphics": {"mode": "off"}}))
    (HOME / ".orvlet/v2/setting.json").write_text(json.dumps({"memoryEnabled": False}))
    env = {"PATH": f"{Path(NODE).parent}:/usr/bin:/bin", "HOME": str(HOME), "USERPROFILE": str(HOME), "ZDOTDIR": str(HOME),
           "TMPDIR": str(RUN / "tmp"), "XDG_CONFIG_HOME": str(HOME / "config"), "XDG_DATA_HOME": str(HOME / "data"), "XDG_CACHE_HOME": str(HOME / "cache"),
           "ORVLET_DATA_BASE_DIR": str(HOME), "ORVLET_STORAGE_DIR": str(HOME / ".orvlet"), "ORVLET_SESSION_DB_PATH": str(HOME / ".orvlet/sessions.db"),
           "ORVLET_BUILTIN_PROVIDER_CONFIG_FILE": str(CANDIDATE / "config/provider/orvlet-builtin.json"), "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE": str(personal),
           "ORVLET_MCP_BRIDGE_FILE": str(HOME / "no-bridge/bridge.json"), "ORVLET_ENV": "test", "ORVLET_TEST_KEYCHAIN_DIR": str(HOME / "test-keychain"),
           "ORVLET_HERDR_REPORT": "off", "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8", "NO_COLOR": "1"}
    report["isolation"] = {"env": env, "cwd": str(WORKSPACE), "port": port, "binding": "127.0.0.1", "credentials": "none; keyless local provider",
        "database": env["ORVLET_SESSION_DB_PATH"], "nativeWindows": False, "osInput": False, "clipboard": False, "gpuOrModelInference": False,
        "effects": "stdin/stdout private PTY and fixture loopback only; deny every tool request"}
    persist()  # isolation proof is durable before launching the owned CLI process
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 34, 110, 0, 0))
    process = subprocess.Popen([NODE, str(CANDIDATE / "apps/orvlet-cli/packages/cli/dist/orvlet.cjs"), "--mode", "build", "--verbose"],
        stdin=slave, stdout=slave, stderr=slave, cwd=WORKSPACE, env=env, start_new_session=True)
    os.close(slave)
    slave = None
    report["process"] = {"pid": process.pid, "pgid": os.getpgid(process.pid), "command": process.args}
    persist()



def pump(duration=0.15):
    if master is None:
        return
    deadline = time.monotonic() + duration
    while time.monotonic() < deadline:
        if select.select([master], [], [], min(0.05, max(0, deadline - time.monotonic())))[0]:
            try:
                output.extend(os.read(master, 65536))
            except OSError:
                break
    (RUN / "terminal.bin").write_bytes(output)


def plain(data):
    return re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", re.sub(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", b"", data)).decode("utf-8", "replace")


def wait_for(predicate, label, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        pump()
        if predicate():
            pump(0.3)
            return
        if process.poll() is not None:
            raise AssertionError(f"CLI exited {process.returncode} before {label}: {plain(bytes(output[-4000:]))}")
    raise AssertionError(f"Timed out waiting for {label}: {plain(bytes(output[-4000:]))}")


def send(data):
    if process is None or master is None:
        return
    if process.poll() is not None:
        return
    try:
        os.write(master, data.encode() if isinstance(data, str) else data)
    except OSError:
        if process.poll() is None:
            raise
    pump(0.2)


def notifications(data):
    osc = re.findall(rb"\x1b\](?:9;|777;notify;)[^\x07]*\x07", data)
    without_osc = re.sub(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", b"", data)
    return [s.decode() for s in osc] + ["\x07"] * without_osc.count(b"\x07")


def completed(prompt, expected):
    pump(0.3)
    send("\x15")  # ordinary clear-draft shortcut before typing the next fixture prompt
    start = len(output)
    send(prompt + "\r")
    wait_for(lambda: ("ROW1002_RESULT_" + prompt) in plain(bytes(output[start:])), prompt)
    got = notifications(bytes(output[start:]))
    assert got == expected, f"{prompt}: got notification bytes {got!r}, expected {expected!r}"
    report["checks"].append({"name": prompt, "notifications": got, "passed": True, "startByte": start, "endByte": len(output)})
    persist()


try:
    acquire()
    wait_for(lambda: "Type a prompt" in plain(bytes(output)), "ordinary stock CLI startup")
    report["checks"].append({"name": "ordinary CLI startup reaches composer with chosen keyless fixture model", "passed": True})
    completed("unknown_focus", [])
    send("\x1b[I")
    completed("focused_completion", [])
    send("\x1b[O")
    completed("blurred_completion", ["\x07"])
    send("\x15")
    start = len(output)
    send("failure_blurred\r")
    wait_for(lambda: "Provider rejected the model request." in plain(bytes(output[start:])), "genuine rejected provider submission")
    assert notifications(bytes(output[start:])) == []
    report["checks"].append({"name": "rejected real provider request stays silent", "passed": True})
    send("\x15")
    start = len(output)
    send("held_cancel\r")
    wait_for(lambda: "held_cancel" in pending, "real submitted request held by fixture provider")
    send("\x1b")
    with lock:
        pending["held_cancel"].set()
    pump(0.8)
    assert notifications(bytes(output[start:])) == []
    report["checks"].append({"name": "cancelled real submitted request stays silent", "passed": True})
    completed("after_cancel", ["\x07"])
    send("\x15")
    start = len(output)
    send("/new extra\r")
    wait_for(lambda: "Usage: /new" in plain(bytes(output[start:])), "resolved local command exitCode1")
    assert notifications(bytes(output[start:])) == []
    report["checks"].append({"name": "resolved local command failure stays silent", "passed": True})
    send("\x15")
    start = len(output)
    send("approval_blurred\r")
    wait_for(lambda: "required: Write" in plain(bytes(output[start:])), "ordinary runtime Write approval")
    assert notifications(bytes(output[start:])) == ["\x07"]
    send("\x1b")  # ordinary deny; no tool execution or persistent approval
    wait_for(lambda: "ROW1002_RESULT_approval_blurred" in plain(bytes(output[start:])), "turn completes after denial")
    assert notifications(bytes(output[start:])) == ["\x07", "\x07"]
    assert not (WORKSPACE / "must-not-exist.txt").exists()
    report["checks"].append({"name": "real runtime approval waiting then denial/completion", "passed": True, "notifications": ["\x07", "\x07"], "writeDidNotExecute": True})
    send("\x15")
    start = len(output)
    send("/notifications osc9\r")
    wait_for(lambda: json.loads(prefs.read_text())["notifications"]["method"] == "osc9", "ordinary notification preference persistence")
    pump(0.6)
    completed("osc9_completion", ["\x1b]9;Orvlet: the turn finished.\x07"])
    send("\x15")
    send("/notifications osc777\r")
    wait_for(lambda: json.loads(prefs.read_text())["notifications"]["method"] == "osc777", "OSC777 preference")
    pump(0.6)
    completed("osc777_completion", ["\x1b]777;notify;Orvlet;Orvlet: the turn finished.\x07"])
    send("\x15")
    send("/notifications off\r")
    wait_for(lambda: json.loads(prefs.read_text())["notifications"]["method"] == "off", "off preference")
    pump(0.6)
    completed("off_completion", [])
    send("\x15")
    start = len(output)
    send("approval_off\r")
    wait_for(lambda: "required: Write" in plain(bytes(output[start:])), "off-mode real runtime approval")
    assert notifications(bytes(output[start:])) == []
    send("\x1b")
    wait_for(lambda: "ROW1002_RESULT_approval_off" in plain(bytes(output[start:])), "off-mode denial result")
    assert notifications(bytes(output[start:])) == []
    report["checks"].append({"name": "off mode suppresses real approval and completion", "passed": True})
    send("\x15")
    confirmation_start = len(output)
    send("\x03")
    wait_for(lambda: "Press Ctrl-C again to exit." in plain(bytes(output[confirmation_start:])), "fresh ordinary exit confirmation")
    send("\x03")
    process.wait(timeout=12)
    try:
        os.killpg(process.pid, 0)
        first_closed = False
    except ProcessLookupError:
        first_closed = True
    report["firstProcessExit"] = {"pid": process.pid, "exitCode": process.returncode, "signals": [], "groupClosed": first_closed}
    assert first_closed, "original CLI group is still alive"
    assert process.returncode in (0, 130)
    master2, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 34, 110, 0, 0))
    os.close(master)
    master = master2
    start = len(output)
    process = subprocess.Popen([NODE, str(CANDIDATE / "apps/orvlet-cli/packages/cli/dist/orvlet.cjs"), "--mode", "build", "--verbose"],
        stdin=slave, stdout=slave, stderr=slave, cwd=WORKSPACE, env=env, start_new_session=True)
    os.close(slave)
    slave = None
    report["reloadProcess"] = {"pid": process.pid, "pgid": os.getpgid(process.pid), "command": process.args}
    persist()
    wait_for(lambda: "Type a prompt" in plain(bytes(output[start:])), "ordinary CLI cold reload")
    send("\x1b[O")
    completed("reload_off", [])
    assert json.loads(prefs.read_text())["notifications"] == {"method": "off", "when": "unfocused"}
    report["checks"].append({"name": "public saved notification method survives cold CLI reload", "passed": True})
    assert not any(x["authorizationPresent"] for x in requests)
    report["checks"].append({"name": "no fabricated provider authorization", "passed": True})
    report["passed"] = True
except Exception as error:
    report["error"] = str(error)
    persist()
finally:
    cleanup_started = True
    errors = []
    cleanup = {"normal": True, "signals": [], "groupClosed": process is None,
               "route": "supported Ctrl-C confirmation", "providerClosed": server is None,
               "ptyClosed": master is None}
    report["cleanup"] = cleanup
    if process is not None:
        try:
            if process.poll() is None:
                send("\x15")
                confirmation_start = len(output)
                send("\x03")
                wait_for(lambda: "Press Ctrl-C again to exit." in plain(bytes(output[confirmation_start:])), "fresh ordinary cleanup exit confirmation")
                send("\x03")
        except Exception as error:
            errors.append({"step": "normal exit input", "error": str(error)})
        try:
            process.wait(timeout=12)
            cleanup["exitCode"] = process.returncode
            cleanup["normal"] = process.returncode in (0, 130)
        except Exception as error:
            cleanup["normal"] = False
            errors.append({"step": "normal child exit", "error": str(error)})
        try:
            os.killpg(process.pid, 0)
            group_live = True
        except ProcessLookupError:
            group_live = False
        except Exception as error:
            group_live = None
            cleanup["groupProbeUnknown"] = True
            errors.append({"step": "owned group probe", "error": str(error)})
        if group_live is True:
            cleanup["normal"] = False
            for sent_signal, name in [(signal.SIGTERM, "SIGTERM"), (signal.SIGKILL, "SIGKILL")]:
                try:
                    os.killpg(process.pid, sent_signal)
                    cleanup["signals"].append(name)
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        pass
                    os.killpg(process.pid, 0)
                except ProcessLookupError:
                    break
                except Exception as error:
                    errors.append({"step": name, "error": str(error)})
                    break
        try:
            os.killpg(process.pid, 0)
            cleanup["groupClosed"] = False
        except ProcessLookupError:
            cleanup["groupClosed"] = True
        except Exception as error:
            cleanup["groupProbeUnknown"] = True
            errors.append({"step": "final group probe", "error": str(error)})
    try:
        with lock:
            gates = list(pending.values())
        for gate in gates:
            gate.set()
    except Exception as error:
        errors.append({"step": "pending gate release", "error": str(error)})
    if server is not None:
        try:
            if server_thread is not None and server_thread.is_alive():
                server.shutdown()
                server_thread.join(timeout=5)
            cleanup["providerThreadClosed"] = server_thread is None or not server_thread.is_alive()
        except Exception as error:
            errors.append({"step": "provider shutdown", "error": str(error)})
        try:
            server.server_close()
            cleanup["providerClosed"] = True
        except Exception as error:
            errors.append({"step": "provider close", "error": str(error)})
    try:
        pump(0.1)
    except Exception as error:
        errors.append({"step": "final PTY capture", "error": str(error)})
    owned_fds = set(fd for fd in [master, master2, slave] if fd is not None)
    fd_errors = []
    for fd in owned_fds:
        try:
            os.close(fd)
        except Exception as error:
            fd_errors.append({"step": "PTY close", "error": str(error)})
    cleanup["ptyClosed"] = not fd_errors
    errors.extend(fd_errors)
    cleanup["errors"] = errors
    report["passed"] = bool(report["passed"] and cleanup["normal"] and cleanup["groupClosed"]
                            and cleanup["providerClosed"] and cleanup["ptyClosed"]
                            and cleanup.get("providerThreadClosed", True) and not cleanup["signals"]
                            and not cleanup.get("groupProbeUnknown") and not errors)
    try:
        (RUN / "terminal.bin").write_bytes(output)
        (RUN / "terminal.txt").write_text(plain(bytes(output)))
        persist()
    except Exception as error:
        report["passed"] = False
        cleanup["errors"].append({"step": "evidence persistence", "error": str(error)})
    print(json.dumps({"run": str(RUN), "passed": report["passed"], "checks": len(report["checks"]),
                      "error": report.get("error"), "cleanup": cleanup}))
sys.exit(0 if report["passed"] else 1)
