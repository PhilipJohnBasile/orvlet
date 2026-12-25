#!/usr/bin/env python3
"""Verify production TUI early input in a disposable POSIX PTY.

Run from any directory with the repository's Node toolchain on PATH:
  python3 scripts/verify-tui-startup-pty.py

Requires Python 3, POSIX PTYs and installed workspace dependencies. Uses a
throwaway home/workspace and fixture startup/submission callbacks. No provider,
real task, user clipboard or full CLI bootstrap is exercised. This is a bounded
startup handoff check, not terminal interoperability or interactive-exit QA.
"""
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time


def main():
    repo = Path(__file__).resolve().parent.parent
    fixture = repo / "apps/orvlet-cli/packages/tui/test/fixtures/startup-pty.ts"
    with tempfile.TemporaryDirectory(prefix="orvlet-startup-pty-") as temporary:
        root = Path(temporary)
        home = root / "home"
        workspace = root / "workspace"
        home.mkdir()
        workspace.mkdir()
        receipt = root / "events.jsonl"
        env = {key: value for key, value in os.environ.items()
               if key in ("PATH", "LANG", "LC_ALL", "TMPDIR")}
        env.update(HOME=str(home), XDG_CONFIG_HOME=str(home / "config"),
                   XDG_DATA_HOME=str(home / "data"), XDG_CACHE_HOME=str(home / "cache"),
                   TERM="xterm-256color")
        master, slave = pty.openpty()
        process = None
        output = b""
        sent = stopped = False
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 28, 100, 0, 0))
            process = subprocess.Popen(
                ["node", "--import", "tsx", str(fixture), str(receipt), str(workspace)],
                stdin=slave, stdout=slave, stderr=slave, env=env, cwd=repo,
                start_new_session=True)
            os.close(slave)
            slave = None
            deadline = time.monotonic() + 22
            while process.poll() is None and time.monotonic() < deadline:
                if select.select([master], [], [], 0.1)[0]:
                    try:
                        output += os.read(master, 65536)
                    except OSError:
                        break
                if len(output) > 4 * 1024 * 1024:
                    raise AssertionError("Terminal output exceeded fixture bound")
                if not sent and b"You can start typing" in output:
                    time.sleep(0.3)
                    os.write(master, b"early PTY fixture\r")
                    sent = True
                events_text = receipt.read_text() if receipt.exists() else ""
                if not stopped and '"submitted"' in events_text and b"PTY fixture response" in output:
                    time.sleep(0.5)
                    process.terminate()
                    stopped = True
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=5)
            events = [json.loads(line) for line in receipt.read_text().splitlines()]
            assert sent, "Startup frame must precede input"
            assert [event["stage"] for event in events][:3] == ["loading", "ready", "submitted"]
            assert [event["text"] for event in events if event["stage"] == "submitted"] == ["early PTY fixture"]
            assert stopped, "Fixture response must render before teardown"
            assert process.returncode == 0, "Controlled SIGTERM renderer cleanup"
            print(json.dumps({"passed": True, "events": events,
                              "scope": "production PTY startup; fixture submission; disposable home; no provider/task/clipboard"}))
        finally:
            if process is not None and process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
            if slave is not None:
                os.close(slave)
            os.close(master)


if __name__ == "__main__":
    main()
