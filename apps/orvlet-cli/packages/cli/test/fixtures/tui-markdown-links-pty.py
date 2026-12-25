"""Runs the production TUI fixture in a PTY at 100x40 and prints the raw terminal bytes as base64.

usage: tui-markdown-links-pty.py <node> <repository> <fixture.ts> <xtversion|plain> [minimum-seconds]

`xtversion` answers the renderer's XTVERSION query the way an OSC 8 capable terminal (WezTerm) does;
`plain` answers nothing, like a terminal without hyperlink support. All state lives in a temporary
directory; no clipboard, keychain, browser or user configuration is touched.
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
import tempfile
import termios
import time

node, repository, fixture, mode = sys.argv[1:5]
minimum_seconds = float(sys.argv[5]) if len(sys.argv) > 5 else 0.0
marker = b"open item"
# The renderer draws each word as its own positioned run, so a two-word phrase need not be
# contiguous in the raw bytes; every fixture also renders a single *_READY word when ready.
ready = re.compile(rb"[A-Z]+_READY")

with tempfile.TemporaryDirectory(prefix="orvlet-tui-links-pty-") as temporary:
    root = Path(temporary)
    home = root / "home"
    workspace = root / "workspace"
    home.mkdir()
    workspace.mkdir()
    env = {key: value for key, value in os.environ.items() if key in ("LANG", "LC_ALL", "TMPDIR")}
    env.update({key: value for key, value in os.environ.items() if key in ("ORVLET_FIXTURE_BROWSER", "ORVLET_FIXTURE_LOG")})
    env.update(
        PATH=f"/usr/bin:/bin:{Path(node).parent}",
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / "config"),
        XDG_DATA_HOME=str(home / "data"),
        XDG_CACHE_HOME=str(home / "cache"),
        TERM="xterm-256color",
        TERM_PROGRAM="WezTerm" if mode == "xtversion" else "",
        ORVLET_FIXTURE_WORKSPACE=str(workspace),
    )
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 100, 0, 0))
    process = subprocess.Popen(
        [node, "--import", "tsx", fixture],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        cwd=repository,
        start_new_session=True,
    )
    os.close(slave)
    output = bytearray()
    answered = False
    try:
        started = time.monotonic()
        deadline = started + minimum_seconds + 25
        while time.monotonic() < deadline and process.poll() is None:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                output.extend(chunk)
                if mode == "xtversion" and not answered and b"\x1b[>0q" in chunk:
                    answered = True
                    os.write(master, b"\x1bP>|WezTerm 20240203\x1b\\")
            if time.monotonic() < started + minimum_seconds:
                continue
            if marker in output or ready.search(bytes(output)):
                time.sleep(1.0)
                quiet_by = time.monotonic() + 3
                while time.monotonic() < quiet_by and select.select([master], [], [], 0.2)[0]:
                    try:
                        output.extend(os.read(master, 65536))
                    except OSError:
                        break
                break
        if marker not in output and not ready.search(bytes(output)):
            raise RuntimeError(f"transcript was not rendered: {bytes(output[-1500:])!r}")
        print(json.dumps({"output": base64.b64encode(bytes(output)).decode()}))
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
        os.close(master)
