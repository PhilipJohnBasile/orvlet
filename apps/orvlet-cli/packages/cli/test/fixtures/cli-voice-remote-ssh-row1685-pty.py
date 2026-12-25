"""Row 1685 over real SSH: `orvlet voice serve --ssh` from the stock built CLI in a private PTY, with
the real /usr/bin/ssh and a user-mode OpenSSH server (/usr/sbin/sshd, no root, no System Settings)
on a high loopback port. The "remote host" is a disposable HOME behind sshd's ForceCommand wrapper;
nothing touches the real ~/.orvlet or ~/.ssh. The Mac side records from the REAL built voice helper
fed a `say` recording through its hermetic --allow-test-audio input (never a microphone, no macOS
prompt) and transcribes with the REAL Orvlet Engine (Silero VAD + Whisper from local folders). The
Mac CLI, the ssh client it starts and the remote CLI run under the repository's offline Seatbelt
profile (loopback connections only). sshd itself runs outside it: its own pre-authentication sandbox
(sandbox_init) cannot start inside another Seatbelt profile; it listens on 127.0.0.1 only.

Both ends are on this one Mac, so the Mac's server port and the remote end of the tunnel must
differ (`--remote-port`): the remote CLI can then reach the Mac only through sshd's forwarded
listener and the ssh client.

argv: node, repository, run dir, voice helper, engine executable, whisper folder, silero .mlmodelc
"""
import base64
import fcntl
import http.client
import json
import os
from pathlib import Path
import pty
import re
import secrets
import select
import signal
import socket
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
RUN.mkdir(parents=True, exist_ok=False)
CLI = REPO / "apps/orvlet-cli/packages/cli/dist/orvlet.cjs"
SIDECAR = REPO / "apps/orvlet-cli/packages/cli/test/fixtures/pty-screen-sidecar.mjs"
PROXY = REPO / "tests/fixtures/voice-helper-test-audio-proxy.mjs"
ALIAS = "orvlet-1685-remote"
USER = subprocess.run(["/usr/bin/id", "-un"], capture_output=True, text=True, check=True).stdout.strip()
report = {"rowId": 1685, "mode": "STOCK_BUILT_CLI_PRIVATE_PTY_REAL_SSH_USER_MODE_SSHD_REAL_HELPER_REAL_ENGINE",
          "microphone": "never (helper --allow-test-audio)", "checks": [], "passed": False}
requests = []
lock = threading.Lock()

# The repository's offline profile (packages/shared/src/command-sandbox-spawn/seatbelt-profile.ts,
# buildOfflineSeatbeltProfile), as the row 1358 real-path fixture uses it.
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
        with lock:
            requests.append({"turn": bool(body.get("tools")), "model": body.get("model")})
        delta = {"role": "assistant", "content": "FIXTURE_REPLY" if body.get("tools") else "Fixture title"}
        base = {"id": "r1685", "created": 1, "model": "fixture-model"}
        self.send_response(200)
        self.send_header("content-type", "text/event-stream" if body.get("stream") else "application/json")
        self.end_headers()
        try:
            if body.get("stream"):
                for d, f in [(delta, None), ({}, "stop")]:
                    self.wfile.write(("data: " + json.dumps({**base, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": d, "finish_reason": f}]}) + "\n\n").encode())
                self.wfile.write(b"data: [DONE]\n\n")
            else:
                self.wfile.write(json.dumps({**base, "object": "chat.completion", "choices": [{"index": 0, "message": delta, "finish_reason": "stop"}],
                                             "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}).encode())
        except (BrokenPipeError, ConnectionResetError):
            pass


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


class Term:
    def __init__(self, argv, env, cwd, cols=140, rows=40):
        self.output = bytearray()
        self.sidecar = subprocess.Popen([NODE, str(SIDECAR), str(cols), str(rows)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, cwd=REPO)
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        self.process = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, cwd=cwd, env=env, start_new_session=True)
        os.close(slave)
        self.closed = False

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
                self.sidecar.stdin.write(f"W {base64.b64encode(chunk).decode()}\n")
                self.sidecar.stdin.flush()

    def screen(self):
        self.sidecar.stdin.write("S\n")
        self.sidecar.stdin.flush()
        return json.loads(self.sidecar.stdout.readline())

    def send(self, data, settle=0.25):
        os.write(self.master, data.encode() if isinstance(data, str) else data)
        self.pump(settle)

    def wait(self, predicate, label, timeout=60, during=None):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.pump()
            if during:
                during()
            if predicate(self.screen()):
                self.pump(0.3)
                return self.screen()
            if self.process.poll() is not None:
                raise AssertionError(f"exited {self.process.returncode} before {label}:\n{self.screen()[-3000:]}")
        raise AssertionError(f"timed out waiting for {label}:\n{self.screen()[-3000:]}")

    def finish(self, label):
        if self.closed:
            return
        self.closed = True
        (RUN / f"terminal-{label}.txt").write_text(self.screen())
        (RUN / f"terminal-{label}.raw.txt").write_text(plain(bytes(self.output)))
        try:
            os.close(self.master)
        except OSError:
            pass
        self.sidecar.stdin.close()
        self.sidecar.wait(timeout=10)


def free_port():
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    return port


def listeners(port):
    """`lsof` rows listening on 127.0.0.1:<port> (empty when nothing listens)."""
    done = subprocess.run(["/usr/sbin/lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN"], capture_output=True, text=True, timeout=30)
    return [line for line in done.stdout.splitlines()[1:] if line.strip()]


def connections(port):
    done = subprocess.run(["/usr/sbin/lsof", "-nP", f"-iTCP:{port}", "-sTCP:ESTABLISHED"], capture_output=True, text=True, timeout=30)
    return [line for line in done.stdout.splitlines()[1:] if line.strip()]


def refused(port):
    probe = socket.socket()
    probe.settimeout(2)
    try:
        probe.connect(("127.0.0.1", port))
        return False
    except OSError:
        return True
    finally:
        probe.close()


def engine_pids():
    found = subprocess.run(["/bin/ps", "-axo", "pid=,command="], capture_output=True, text=True).stdout
    return [int(p[0]) for p in (line.split(None, 1) for line in found.splitlines())
            if len(p) == 2 and p[1].split(" ", 1)[0] == ENGINE and int(p[0]) != os.getpid()]


def say(name, text):
    path = AUDIO / f"{name}.wav"
    subprocess.run(["/usr/bin/say", "--data-format=LEI16@16000", "-o", str(path), text], check=True, timeout=60)
    return str(path)


def environment(home, extra):
    return {"HOME": str(home), "USERPROFILE": str(home), "ZDOTDIR": str(home), "TMPDIR": str(home / "tmp"),
            "XDG_CONFIG_HOME": str(home / "config"), "XDG_DATA_HOME": str(home / "data"), "XDG_CACHE_HOME": str(home / "cache"),
            "ORVLET_DATA_BASE_DIR": str(home), "ORVLET_STORAGE_DIR": str(home / ".orvlet"), "ORVLET_SESSION_DB_PATH": str(home / ".orvlet/sessions.db"),
            "ORVLET_BUILTIN_PROVIDER_CONFIG_FILE": str(REPO / "config/provider/orvlet-builtin.json"),
            "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE": str(home / ".orvlet/v2/provider_config.json"),
            "ORVLET_MCP_BRIDGE_FILE": str(home / "no-bridge/bridge.json"), "ORVLET_ENV": "test", "ORVLET_TEST_KEYCHAIN_DIR": str(home / "test-keychain"),
            "ORVLET_HERDR_REPORT": "off", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8", **extra}


def make_home(name, provider_port):
    home = RUN / name
    workspace = home / "project"
    for directory in [home / ".orvlet/v2", home / ".orvlet/cli", workspace, home / "tmp"]:
        directory.mkdir(parents=True, exist_ok=True)
    (home / ".orvlet/v2/provider_config.json").write_text(json.dumps({"schemaVersion": 1, "config": {
        "providerConfigRules": {"providerRules": [{"providerId": "fixture", "templateId": "local-openai-compatible", "providerName": "Fixture", "enabled": True,
            "config": {"group": "standard-personal", "access": {"type": "api-key"}, "api": {"type": "openai-chat-completions", "baseUrl": f"http://127.0.0.1:{provider_port}/v1"}, "personalModelIds": ["fixture-model"]}}]},
        "modelConfigRules": {"providerModelRules": [], "manualProviderModelRules": []},
        "defaultModelSelection": {"providerId": "fixture", "modelId": "fixture-model"}}}))
    (home / ".orvlet/cli/tui.json").write_text(json.dumps({"version": 1, "markdownGraphics": {"mode": "off"}, "notifications": {"method": "off", "when": "unfocused"}}))
    (home / ".orvlet/cli/voice.json").write_text(json.dumps({"version": 1, "enabled": True}))
    return home, workspace


AUDIO = RUN / "audio"
AUDIO.mkdir()
SSHD = RUN / "sshd"
SSHD.mkdir()
SHIMS = RUN / "mac-bin"
SHIMS.mkdir()
REMOTE_BIN = RUN / "remote-bin"
REMOTE_BIN.mkdir()
ZDOT = RUN / "remote-zdotdir"
ZDOT.mkdir()
server = sshd = mac = None
blocker = None
token = None
try:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    provider_port = server.server_address[1]
    ssh_port, mac_port, remote_port = free_port(), free_port(), free_port()
    assert len({ssh_port, mac_port, remote_port}) == 3

    # ---- A disposable SSH world: keys, user-mode sshd, client config -------------------------
    for key in ["host_key", "client_key"]:
        subprocess.run(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", f"orvlet-1685-{key}", "-f", str(SSHD / key)], check=True, timeout=30)
    (SSHD / "authorized_keys").write_text((SSHD / "client_key.pub").read_text())
    remote_home, remote_workspace = make_home("remote-home", provider_port)
    mac_home, _mac_workspace = make_home("mac-home", provider_port)
    (REMOTE_BIN / "orvlet").write_text(f'#!/bin/sh\nexec "{NODE}" "{CLI}" "$@"\n')
    (REMOTE_BIN / "orvlet").chmod(0o755)
    remote_env = environment(remote_home, {"PATH": f"{REMOTE_BIN}:{Path(NODE).parent}:/usr/bin:/bin",
                                           "ORVLET_VOICE_HELPER": str(remote_home / "no-helper")})
    exports = " ".join(f'"{k}={v}"' for k, v in remote_env.items())
    commands_log = RUN / "remote-commands.log"
    wrapper = SSHD / "force-command.sh"
    profile_file = SSHD / "offline.sb"
    profile_file.write_text(OFFLINE_PROFILE + "\n")
    # The remote side of every SSH command: the disposable remote HOME, `orvlet` first in PATH, and a
    # clean environment (TERM from the SSH client is kept so the TUI draws as it would on a host).
    wrapper.write_text("#!/bin/sh\n"
                       f'printf "%s\\n" "$SSH_ORIGINAL_COMMAND" >> "{commands_log}"\n'
                       f'cd "{remote_workspace}" || exit 1\n'
                       f'exec /usr/bin/sandbox-exec -f "{profile_file}" /usr/bin/env -i {exports} "TERM=${{TERM:-dumb}}" /bin/sh -c "$SSH_ORIGINAL_COMMAND"\n')
    wrapper.chmod(0o755)
    (SSHD / "sshd_config").write_text("\n".join([
        "ListenAddress 127.0.0.1", f"HostKey {SSHD / 'host_key'}", f"PidFile {SSHD / 'sshd.pid'}",
        f"AuthorizedKeysFile {SSHD / 'authorized_keys'}", "UsePAM no", "PasswordAuthentication no",
        "KbdInteractiveAuthentication no", "PubkeyAuthentication yes", "StrictModes no", f"AllowUsers {USER}",
        f"ForceCommand {wrapper}", f"SetEnv ZDOTDIR={ZDOT}", "AllowTcpForwarding remote", "GatewayPorts no",
        "AllowAgentForwarding no", "X11Forwarding no", "PermitTTY yes", "PermitUserEnvironment no", "LogLevel DEBUG1", ""]))
    (SSHD / "known_hosts").write_text(f"[127.0.0.1]:{ssh_port} {(SSHD / 'host_key.pub').read_text().strip()}\n")
    (SSHD / "ssh_config").write_text("\n".join([
        f"Host {ALIAS}", "  HostName 127.0.0.1", f"  Port {ssh_port}", f"  User {USER}", f"  IdentityFile {SSHD / 'client_key'}",
        "  IdentitiesOnly yes", "  IdentityAgent none", f"  UserKnownHostsFile {SSHD / 'known_hosts'}", "  GlobalKnownHostsFile /dev/null",
        "  StrictHostKeyChecking yes", "  BatchMode yes", "  UpdateHostKeys no", "  ControlMaster no", "  LogLevel ERROR", ""]))
    # `voice serve` finds `ssh` through PATH: this shim runs the real /usr/bin/ssh with the disposable config.
    (SHIMS / "ssh").write_text(f'#!/bin/sh\nexec /usr/bin/ssh -F "{SSHD / "ssh_config"}" "$@"\n')
    (SHIMS / "ssh").chmod(0o755)
    check = subprocess.run(["/usr/sbin/sshd", "-t", "-f", str(SSHD / "sshd_config"), "-p", str(ssh_port)], capture_output=True, text=True, timeout=30)
    assert check.returncode == 0, check.stderr
    sshd_log = RUN / "sshd.log"
    sshd = subprocess.Popen(["/usr/sbin/sshd", "-D", "-f", str(SSHD / "sshd_config"), "-p", str(ssh_port), "-E", str(sshd_log)],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, start_new_session=True)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline and not (sshd_log.exists() and "Server listening" in sshd_log.read_text()):
        assert sshd.poll() is None, sshd.stderr.read().decode()
        time.sleep(0.1)
    assert "Server listening on 127.0.0.1" in sshd_log.read_text()
    # The profile is enforced: inside it a non-loopback connection is refused (EPERM).
    probe = subprocess.run([*OFFLINE, sys.executable, "-I", "-c",
                            "import socket\ntry:\n    socket.create_connection(('1.1.1.1', 443), 3); print('ok')\nexcept OSError as e:\n    print(type(e).__name__ + ':' + str(e.errno))"],
                           capture_output=True, text=True, timeout=30).stdout.strip()
    assert probe == "PermissionError:1", probe
    ok("a user-mode OpenSSH server runs without root on a loopback port; the CLIs and ssh run under the offline Seatbelt profile",
       sshd="/usr/sbin/sshd", uid=os.getuid(), port=ssh_port, listening=listeners(ssh_port), offlineProbe={"tcp 1.1.1.1:443": probe})

    # ---- The Mac: real helper (test audio), real engine, local Whisper ------------------------
    (mac_home / ".orvlet/v2/setting.json").write_text(json.dumps({"memoryEnabled": False, "voiceDictationEngine": "localWhisper",
                                                                  "voiceWhisperModelPath": WHISPER, "voiceSileroVadModelPath": VAD}))
    plan_path = RUN / "voice-plan.json"
    plan_path.write_text(json.dumps([{"audioFile": say("spoken", "[[slnc 800]] Please summarize the notes file. [[slnc 400]]")}]))
    proxy = mac_home / "orvlet-voice"
    proxy.write_text(f'#!/bin/sh\nexec "{NODE}" "{PROXY}" "$@"\n')
    proxy.chmod(0o755)
    helper_log = RUN / "helper-requests.jsonl"
    mac_env = environment(mac_home, {"PATH": f"{SHIMS}:{Path(NODE).parent}:/usr/bin:/bin", "TERM": "xterm-256color",
                                     "ORVLET_VOICE_HELPER": str(proxy), "ORVLET_ENGINE_EXECUTABLE": ENGINE,
                                     "VOICE_PROXY_HELPER": HELPER, "VOICE_PROXY_PLAN": str(plan_path), "VOICE_PROXY_LOG": str(helper_log)})
    report["isolation"] = {"run": str(RUN), "macHome": str(mac_home), "remoteHome": str(remote_home), "sshPort": ssh_port,
                           "macPort": mac_port, "remotePort": remote_port, "providerPort": provider_port, "alias": ALIAS,
                           "helper": HELPER, "engine": ENGINE, "whisper": WHISPER, "vad": VAD}
    persist()

    def helper_starts():
        if not helper_log.exists():
            return []
        return [json.loads(line) for line in helper_log.read_text().splitlines() if '"method":"start"' in line]

    remote_file = remote_home / ".orvlet/cli/remote-mic.json"
    mac = Term([*OFFLINE, NODE, str(CLI), "voice", "serve", "--port", str(mac_port), "--ssh", ALIAS,
                "--remote-port", str(remote_port), "--", "--mode", "build"], mac_env, mac_home)
    mac.wait(lambda s: "Type a prompt" in s, "the remote CLI's TUI over ssh -t", timeout=120)
    commands = commands_log.read_text().splitlines()
    assert commands == ["umask 077 && mkdir -p ~/.orvlet/cli && cat > ~/.orvlet/cli/remote-mic.json", "orvlet --mode build"], commands
    assert oct(remote_file.stat().st_mode & 0o777) == "0o600", oct(remote_file.stat().st_mode)
    saved = json.loads(remote_file.read_text())
    token = saved["token"]
    assert saved["version"] == 1 and saved["port"] == remote_port and re.fullmatch(r"[A-Za-z0-9_-]{43}", token)
    ok("serve --ssh wrote the remote file through ssh (mode 0600, the remote port) and started the remote CLI with ssh -t",
       remoteCommands=commands, mode="0600", filePort=saved["port"], tokenLength=len(token))
    mac_listen, tunnel_listen = listeners(mac_port), listeners(remote_port)
    assert mac_listen and all(row.split()[0] == "node" and "127.0.0.1:" in row for row in mac_listen), mac_listen
    assert tunnel_listen and all(row.split()[0].startswith("sshd") and "127.0.0.1:" in row for row in tunnel_listen), tunnel_listen
    ok("the Mac's server listens on 127.0.0.1 only; the remote end of the -R tunnel is sshd's own listener",
       macPortListeners=mac_listen, remotePortListeners=tunnel_listen)
    argv = subprocess.run(["/bin/ps", "-axww", "-o", "pid=,command="], capture_output=True, text=True, timeout=30).stdout
    envs = subprocess.run(["/bin/ps", "-E", "-axww", "-o", "pid=,command="], capture_output=True, text=True, timeout=30).stdout
    assert token not in argv and token not in envs
    ours = [line.strip()[:200] for line in argv.splitlines() if str(RUN) in line or "/usr/bin/ssh " in line or "sshd" in line]
    ok("the token is in no process's argv or environment (ps -axww and ps -E)", processesScanned=len(argv.splitlines()),
       environmentBytesScanned=len(envs), relatedProcesses=ours)

    # ---- /voice in the remote CLI: the Mac records (test audio) and transcribes ----------------
    seen = []

    def snapshot():
        if len(seen) < 40:
            rows = [row for row in connections(mac_port) if row.split()[0] == "ssh"]
            if rows:
                seen.append(rows)

    mac.send("\x15")
    mac.send("/voice")
    mac.send("\r", 0.5)
    screen = mac.wait(lambda s: "summarize" in composer_line(s).lower(), "the spoken phrase in the remote draft", timeout=240, during=snapshot)
    draft = composer_line(screen)
    starts = helper_starts()
    assert len(starts) == 1 and starts[0]["params"].get("audioFile"), starts
    assert seen, "the Mac's server had a connection from the ssh client (the tunnel) during dictation"
    pids = engine_pids()
    assert pids, "the Mac CLI started its private Orvlet Engine"
    ok("the remote CLI's /voice reached the Mac through the -R tunnel; Whisper's text of the recording is in the remote draft",
       draft=draft, helperStarts=len(starts), audioFile=Path(starts[0]["params"]["audioFile"]).name,
       sshClientConnectionsToMacServer=seen[0], enginePids=pids)
    assert not any(r["turn"] for r in requests), "the dictated draft was not sent"
    mac.send("\x15", 0.5)

    # ---- A wrong token in the remote file: 401 over the tunnel, the helper never starts ---------
    wrong = secrets.token_urlsafe(32)
    assert wrong != token
    remote_file.write_text(json.dumps({"version": 1, "port": remote_port, "token": wrong}) + "\n")
    remote_file.chmod(0o600)
    connection = http.client.HTTPConnection("127.0.0.1", remote_port, timeout=10)
    connection.request("POST", "/v1/dictation", body="{}", headers={"authorization": f"Bearer {wrong}", "content-type": "application/json"})
    status = connection.getresponse().status
    connection.close()
    assert status == 401, status
    start_screen = mac.screen()
    mac.send("/voice")
    mac.send("\r", 0.5)
    fragment = "The Mac refused the remote dictation"
    mac.wait(lambda s: s.count(fragment) > start_screen.count(fragment), "the refusal in the remote CLI", timeout=60)
    mac.pump(2.0)
    assert len(helper_starts()) == 1, "no helper session started for the wrong token"
    ok("a wrong token in the remote file is refused over the tunnel (401) and the helper never starts",
       directStatusThroughTunnel=status, remoteCliMessage=fragment, helperStarts=len(helper_starts()))

    # ---- Exit the remote CLI: the session ends, the server stops, the file is removed ----------
    mac.send("\x15")
    mac.send("\x03", 0.5)
    mac.send("\x03", 0.5)
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and mac.process.poll() is None:
        mac.pump(0.3)
    mac.pump(0.5)
    exit_code = mac.process.returncode
    raw = plain(bytes(mac.output))
    report["macExitCode"] = exit_code
    time.sleep(2.0)
    leftover_engine = engine_pids()
    after = {"remoteFileExists": remote_file.exists(), "macPortListeners": listeners(mac_port), "remotePortListeners": listeners(remote_port),
             "macPortRefused": refused(mac_port), "remotePortRefused": refused(remote_port), "engineLeftover": leftover_engine}
    report["after"] = after
    persist()
    assert exit_code == 0, f"serve exited {exit_code}"
    assert "The remote session ended; remote dictation stopped." in raw
    assert not after["remoteFileExists"] and not after["macPortListeners"] and not after["remotePortListeners"]
    assert after["macPortRefused"] and after["remotePortRefused"] and not leftover_engine
    log_text = sshd_log.read_text()
    ok("exiting the remote CLI ends the ssh session; serve exits 0, the remote file is removed, nothing listens on either port",
       macExitCode=exit_code, remoteCommands=commands_log.read_text().splitlines(), **after,
       sshdSessionLines=[line for line in log_text.splitlines() if "Accepted publickey" in line or "Disconnected from user" in line or "tcpip-forward" in line][:20])
    mac.finish("mac-serve-ssh")

    # ---- A taken remote port: ExitOnForwardFailure ends the session ------------------------------
    blocked_port, second_mac_port = free_port(), free_port()
    blocker = socket.socket()
    blocker.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    blocker.bind(("127.0.0.1", blocked_port))
    blocker.listen()
    blocker.settimeout(0.2)
    received = []

    def drain():
        while blocker is not None:
            try:
                client, _ = blocker.accept()
            except (socket.timeout, OSError):
                if blocker is None or blocker.fileno() < 0:
                    return
                continue
            client.settimeout(2)
            try:
                received.append(client.recv(65536).decode("latin-1"))
            except OSError:
                pass
            client.close()

    threading.Thread(target=drain, daemon=True).start()
    before = len(commands_log.read_text().splitlines())
    t0 = time.monotonic()
    taken = subprocess.run([*OFFLINE, NODE, str(CLI), "voice", "serve", "--port", str(second_mac_port), "--ssh", ALIAS,
                            "--remote-port", str(blocked_port), "--", "--mode", "build"],
                           env=mac_env, cwd=mac_home, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
    later = commands_log.read_text().splitlines()[before:]
    assert taken.returncode != 0, taken.stdout + taken.stderr
    assert "remote port forwarding failed" in taken.stderr.lower(), taken.stderr
    assert not remote_file.exists() and not listeners(second_mac_port)
    assert not any("authorization" in chunk.lower() for chunk in received), "the token reached the other listener"
    ok("a remote port another process holds: ssh ends the session (ExitOnForwardFailure), serve exits non-zero, no token reaches that listener",
       exitCode=taken.returncode, seconds=round(time.monotonic() - t0, 2), remoteCommands=later,
       stderr=taken.stderr.strip().splitlines()[-4:], bytesToOtherListener=sum(len(c) for c in received))
    report["passed"] = True
except Exception as error:  # noqa: BLE001 - recorded for review
    report["error"] = f"{type(error).__name__}: {error}"
finally:
    cleanup = report.setdefault("cleanup", {})
    if mac is not None:
        if mac.process.poll() is None:
            try:
                os.killpg(mac.process.pid, signal.SIGKILL)
                cleanup["macKilled"] = True
            except ProcessLookupError:
                pass
        mac.finish("mac-serve-ssh")
    if blocker is not None:
        held, blocker = blocker, None
        held.close()
    if sshd is not None:
        os.killpg(sshd.pid, signal.SIGTERM)
        try:
            sshd.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(sshd.pid, signal.SIGKILL)
        cleanup["sshdExit"] = sshd.returncode
    for pid in engine_pids():
        os.kill(pid, signal.SIGKILL)
        cleanup.setdefault("engineKilled", []).append(pid)
    if server is not None:
        server.shutdown()
    # Keys are disposable; the client and host private keys are not kept with the evidence.
    for key in ["host_key", "client_key"]:
        (SSHD / key).unlink(missing_ok=True)
    if token is not None:
        for path in RUN.rglob("*"):
            if path.is_file() and path.suffix in (".txt", ".json", ".log", ".jsonl"):
                if token in path.read_text(errors="replace"):
                    report["passed"] = False
                    report.setdefault("tokenFoundIn", []).append(str(path))
    persist()
    print(json.dumps({"run": str(RUN), "passed": report["passed"], "checks": [c["name"] for c in report["checks"]], "error": report.get("error")}))
sys.exit(0 if report["passed"] else 1)
