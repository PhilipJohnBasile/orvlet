#!/usr/bin/env python3
"""Native-only row 1405 relay; see specs/tui.md. No mouse input is synthesized.

Run --self-test without a terminal, AppKit, or clipboard access. Native mode must
run inside a newly opened terminal window. Its receipt is observation evidence,
not a pass claim: screenshots must establish search and the pasted prompt.
"""

import argparse
import base64
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import subprocess
import sys
import tempfile
import termios
import time
import tty
import unittest


MARKER = b"TARGET_UNIQUE_SELECTION"
OSC52 = b"\x1b]52;c;" + base64.b64encode(MARKER) + b"\x07"
MOUSE = re.compile(rb"\x1b\[<(\d+);\d+;\d+([Mm])")


class Evidence:
    """Bounded streaming observations; input/output contents are never persisted."""

    def __init__(self):
        self.input_tail = b""
        self.output_tail = b""
        self.facts = {
            "osc52ExactMarkerEmitted": False,
            "transcriptMarkerRendered": False,
            "searchBarRendered": False,
            "copyNoticeRendered": False,
            "pasteNoticeRendered": False,
            "leftPresses": 0,
            "leftReleases": 0,
            "selectionMotions": 0,
            "rightPresses": 0,
        }

    def input(self, chunk):
        data = self.input_tail + chunk
        end = 0
        for match in MOUSE.finditer(data):
            button, kind = int(match[1]), match[2]
            field = {
                (0, b"M"): "leftPresses",
                (0, b"m"): "leftReleases",
                (32, b"M"): "selectionMotions",
                (2, b"M"): "rightPresses",
            }.get((button, kind))
            if field:
                self.facts[field] = min(10000, self.facts[field] + 1)
            end = match.end()
        self.input_tail = data[end:][-64:]

    def output(self, chunk):
        data = self.output_tail + chunk
        before = self.facts["osc52ExactMarkerEmitted"]
        for field, needle in (
            ("osc52ExactMarkerEmitted", OSC52),
            ("transcriptMarkerRendered", MARKER),
            ("searchBarRendered", b"Search transcript"),
            ("copyNoticeRendered", b"Copied selected text to clipboard."),
            ("pasteNoticeRendered", b"Pasted 23 characters."),
        ):
            self.facts[field] = self.facts[field] or needle in data
        self.output_tail = data[-128:]
        return not before and self.facts["osc52ExactMarkerEmitted"]


def fixture_environment(root, source):
    env = {key: source[key] for key in ("LANG", "LC_ALL", "TMPDIR", "TERM", "COLORTERM") if key in source}
    env.update(
        PATH="/usr/bin:/bin:/usr/sbin:/sbin",
        HOME=str(root / "home"),
        XDG_CONFIG_HOME=str(root / "home/config"),
        XDG_DATA_HOME=str(root / "home/data"),
        XDG_CACHE_HOME=str(root / "home/cache"),
        ORVLET_FIXTURE_WORKSPACE=str(root / "workspace"),
    )
    env.setdefault("TERM", "xterm-256color")
    return env


def write_receipt(path, value):
    temporary = path.with_suffix(".new")
    temporary.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")
    temporary.chmod(0o600)
    temporary.replace(path)


def stop_group(process):
    if process is None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(timeout=2)


def guard_command(process, command, **fields):
    process.stdin.write((json.dumps({"command": command, **fields}) + "\n").encode())
    process.stdin.flush()


def write_all(descriptor, chunk, write=os.write):
    remaining = memoryview(chunk)
    while remaining:
        count = write(descriptor, remaining)
        if count <= 0:
            raise OSError("terminal_write_closed")
        remaining = remaining[count:]


def control(output, action):
    descriptor = os.open(output / "control.fifo", os.O_WRONLY | os.O_NONBLOCK)
    try:
        os.write(descriptor, (action + "\n").encode())
    finally:
        os.close(descriptor)
    print(json.dumps({"controlQueued": action}))


def native_session(args):
    if sys.platform != "darwin" or not sys.stdin.isatty() or not sys.stdout.isatty():
        raise RuntimeError("native_terminal_required")
    repository = Path(__file__).resolve().parents[2]
    fixture = repository / "apps/orvlet-cli/packages/cli/test/fixtures/tui-transcript-mouse-clipboard-pty.ts"
    if not args.output.is_absolute() or args.output.exists():
        raise RuntimeError("new_absolute_output_directory_required")
    if not args.node.is_file() or not args.guard.is_file() or not fixture.is_file():
        raise RuntimeError("fixture_executable_unavailable")
    os.umask(0o077)
    args.output.mkdir(mode=0o700)
    root = args.output / "disposable"
    for directory in (root / "home", root / "workspace"):
        directory.mkdir(parents=True, mode=0o700)
    fifo = args.output / "control.fifo"
    os.mkfifo(fifo, 0o600)
    control_fd = os.open(fifo, os.O_RDWR | os.O_NONBLOCK)
    state = {"schema": 1, "terminalDeclaredByOperator": args.terminal_name,
             "status": "starting", "nativeUiReviewRequired": True,
             "mouseInputSynthesized": False, "rawTranscriptRetained": False,
             "clipboardCommands": "system /usr/bin/pbcopy and /usr/bin/pbpaste"}
    evidence = Evidence()
    state["observations"] = evidence.facts
    receipt = args.output / "session.json"
    guard = process = None
    master = None
    original_tty = None
    stop = False
    reason = "watchdog"
    checkpoint_at = None
    guard_buffer = b""
    control_buffer = b""

    def request_stop(signum, _frame):
        nonlocal stop, reason
        stop = True
        reason = "signal"

    for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, request_stop)

    try:
        guard = subprocess.Popen(
            [str(args.guard), "--receipt", str(args.output / "clipboard.json"),
             "--parent-pid", str(os.getpid()), "--timeout", str(args.timeout + 15)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        if not select.select([guard.stdout], [], [], 8)[0]:
            raise RuntimeError("clipboard_guard_not_ready")
        ready = json.loads(guard.stdout.readline())
        if ready.get("ready") is not True:
            raise RuntimeError("clipboard_snapshot_unavailable")
        state["clipboardSnapshotCaptured"] = True
        master, slave = pty.openpty()
        size = fcntl.ioctl(sys.stdin.fileno(), termios.TIOCGWINSZ, b"\0" * 8)
        fcntl.ioctl(slave, termios.TIOCSWINSZ, size)
        try:
            process = subprocess.Popen(
                [str(args.node), "--import", "tsx", str(fixture)],
                stdin=slave, stdout=slave, stderr=slave, cwd=repository,
                env=fixture_environment(root, os.environ), start_new_session=True,
            )
        finally:
            os.close(slave)
        guard_command(guard, "watch", processGroup=process.pid)
        state.update(status="running", relayPid=os.getpid(), fixturePid=process.pid)
        write_receipt(receipt, state)
        original_tty = termios.tcgetattr(sys.stdin.fileno())
        tty.setraw(sys.stdin.fileno())
        deadline = time.monotonic() + args.timeout
        last_saved = time.monotonic()
        while not stop and process.poll() is None and time.monotonic() < deadline:
            readable, _, _ = select.select([master, sys.stdin.fileno(), control_fd, guard.stdout], [], [], 0.1)
            for descriptor in readable:
                if descriptor == master:
                    try:
                        chunk = os.read(master, 65536)
                    except OSError:
                        stop = True
                        reason = "fixture_exited"
                        break
                    if not chunk:
                        stop = True
                        reason = "fixture_exited"
                        break
                    if evidence.output(chunk):
                        # Observe after the real native writer had time to finish; no polling.
                        checkpoint_at = time.monotonic() + 0.75
                    write_all(sys.stdout.fileno(), chunk)
                elif descriptor == sys.stdin.fileno():
                    chunk = os.read(sys.stdin.fileno(), 65536)
                    if not chunk:
                        stop = True
                        reason = "terminal_input_closed"
                        break
                    evidence.input(chunk)
                    write_all(master, chunk)
                elif descriptor == control_fd:
                    control_buffer = (control_buffer + os.read(control_fd, 1024))[-4096:]
                    while b"\n" in control_buffer:
                        command, control_buffer = control_buffer.split(b"\n", 1)
                        if command == b"verify":
                            guard_command(guard, "verify")
                        elif command == b"finish":
                            stop = True
                            reason = "operator_finished"
                else:
                    chunk = os.read(guard.stdout.fileno(), 4096)
                    if not chunk:
                        raise RuntimeError("clipboard_guard_exited")
                    guard_buffer += chunk
                    if len(guard_buffer) > 8192:
                        raise RuntimeError("clipboard_guard_protocol_invalid")
                    while b"\n" in guard_buffer:
                        line, guard_buffer = guard_buffer.split(b"\n", 1)
                        reply = json.loads(line)
                        if "markerVerified" in reply:
                            state["clipboardMarkerVerified"] = reply["markerVerified"] is True
            if checkpoint_at is not None and time.monotonic() >= checkpoint_at:
                guard_command(guard, "verify")
                checkpoint_at = None
            size_now = fcntl.ioctl(sys.stdin.fileno(), termios.TIOCGWINSZ, b"\0" * 8)
            if size_now != size:
                size = size_now
                fcntl.ioctl(master, termios.TIOCSWINSZ, size)
                os.killpg(process.pid, signal.SIGWINCH)
            if time.monotonic() - last_saved >= 0.5:
                write_receipt(receipt, state)
                last_saved = time.monotonic()
        if process.poll() is not None:
            reason = "fixture_exited"
    except Exception:
        # Child diagnostics and terminal bytes can contain private content. Keep fixed codes only.
        reason = "session_failed"
        raise
    finally:
        try:
            stop_group(process)
        except (OSError, subprocess.TimeoutExpired):
            state["fixtureCleanupIncomplete"] = True
        if guard is not None:
            try:
                if guard.poll() is None:
                    guard_command(guard, "finish")
                guard.wait(timeout=6)
            except (OSError, subprocess.TimeoutExpired):
                # Signal asks the independent guard to restore; do not SIGKILL its in-memory backup.
                try:
                    guard.terminate()
                    guard.wait(timeout=4)
                except (OSError, subprocess.TimeoutExpired):
                    state["clipboardGuardStillRunning"] = True
            finally:
                for stream in (guard.stdin, guard.stdout):
                    try:
                        stream.close()
                    except OSError:
                        pass
        if original_tty is not None:
            termios.tcsetattr(sys.stdin.fileno(), termios.TCSADRAIN, original_tty)
            os.write(sys.stdout.fileno(), b"\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1049l\x1b[0m\x1b[?25h")
        if master is not None:
            os.close(master)
        os.close(control_fd)
        fifo.unlink(missing_ok=True)
        state.update(status="finished", finishedBy=reason)
        write_receipt(receipt, state)
    print("Native TUI observation finished; review session.json, clipboard.json, and private screenshots.")


class PureTests(unittest.TestCase):
    def test_short_writes_forward_every_byte_unchanged(self):
        forwarded = bytearray()
        def short_write(_descriptor, chunk):
            forwarded.extend(chunk[:2])
            return min(2, len(chunk))
        original = b"real keyboard and mouse bytes\x1b[<2;5;7M"
        write_all(1, original, short_write)
        self.assertEqual(bytes(forwarded), original)
        with self.assertRaises(OSError):
            write_all(1, b"x", lambda _descriptor, _chunk: 0)

    def test_split_mouse_sequences_are_counted_once(self):
        evidence = Evidence()
        stream = b"\x1b[<0;4;5M\x1b[<32;27;5M\x1b[<0;27;5m\x1b[<2;4;5M"
        for byte in stream:
            evidence.input(bytes([byte]))
        for key in ("leftPresses", "selectionMotions", "leftReleases", "rightPresses"):
            self.assertEqual(evidence.facts[key], 1)
        evidence.input(b"unrelated keyboard text")
        self.assertEqual(evidence.facts["rightPresses"], 1)

    def test_output_matches_only_exact_marker_and_is_bounded(self):
        evidence = Evidence()
        evidence.output(b"\x1b]52;c;wrong\x07")
        self.assertFalse(evidence.facts["osc52ExactMarkerEmitted"])
        edges = [evidence.output(bytes([byte])) for byte in OSC52]
        self.assertEqual(edges.count(True), 1)
        evidence.output(b"x" * 100000)
        self.assertLessEqual(len(evidence.output_tail), 128)
        self.assertFalse(evidence.output(OSC52))

    def test_environment_is_disposable_and_uses_system_clipboard_commands(self):
        env = fixture_environment(Path("/disposable"), {"HOME": "/private-user", "PATH": "/fake", "TOKEN": "secret"})
        self.assertEqual(env["HOME"], "/disposable/home")
        self.assertEqual(env["PATH"], "/usr/bin:/bin:/usr/sbin:/sbin")
        self.assertNotIn("TOKEN", env)

    def test_receipt_has_no_stream_content(self):
        evidence = Evidence()
        evidence.input(b"private typed input")
        evidence.output(b"private terminal output")
        with tempfile.TemporaryDirectory(prefix="orvlet-tui-pure-") as directory:
            path = Path(directory) / "receipt.json"
            write_receipt(path, evidence.facts)
            self.assertNotIn("private", path.read_text())
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--control", type=Path)
    parser.add_argument("--action", choices=("verify", "finish"))
    parser.add_argument("--output", type=Path)
    parser.add_argument("--node", type=Path)
    parser.add_argument("--guard", type=Path)
    parser.add_argument("--terminal-name")
    parser.add_argument("--timeout", type=int, default=180)
    args = parser.parse_args()
    if args.self_test:
        result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(PureTests))
        return 0 if result.wasSuccessful() else 1
    if args.control and args.action:
        control(args.control, args.action)
        return 0
    if not all((args.output, args.node, args.guard, args.terminal_name)) or not 10 <= args.timeout <= 600:
        parser.error("native mode requires --output, --node, --guard, --terminal-name and timeout 10..600")
    try:
        native_session(args)
    except Exception:
        print("Native TUI session could not complete; inspect only the bounded local receipts.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
