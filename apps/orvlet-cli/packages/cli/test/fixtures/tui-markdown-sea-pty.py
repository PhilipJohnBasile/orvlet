"""Runs the packaged single-executable CLI (`dist/orvlet-<platform>-<arch>`) in a 100x60 PTY, imports
an Orvlet task bundle through the composer (`/import <bundle>` typed key by key, then Enter), waits
for the transcript, ends the CLI with SIGTERM and prints the raw terminal bytes as base64 JSON.

usage: tui-markdown-sea-pty.py <binary> <bundle.json> <xtversion-reply|""> <TERM_PROGRAM|""> <COLORTERM|"">

A non-empty xtversion reply answers the renderer's XTVERSION query (CSI > 0 q) the way that terminal
does. HOME, the Orvlet storage, the SEA runtime cache and the workspace live in a temporary directory
that is removed afterwards; no model, provider, clipboard, keychain or user configuration is used.
"""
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
import tempfile
import termios
import time

binary, bundle, xtversion, term_program, colorterm = sys.argv[1:6]
COLS, ROWS = 100, 60
marker = b"open item"

with tempfile.TemporaryDirectory(prefix="orvlet-tui-sea-pty-") as temporary:
    root = Path(temporary)
    home = root / "home"
    workspace = root / "workspace"
    home.mkdir()
    workspace.mkdir()
    env = {key: value for key, value in os.environ.items() if key in ("LANG", "LC_ALL", "TMPDIR")}
    env.update(
        PATH="/usr/bin:/bin",
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / "config"),
        XDG_DATA_HOME=str(home / "data"),
        XDG_CACHE_HOME=str(home / "cache"),
        TERM="xterm-256color",
    )
    if term_program:
        env["TERM_PROGRAM"] = term_program
    if colorterm:
        env["COLORTERM"] = colorterm
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    process = subprocess.Popen(
        [binary], stdin=slave, stdout=slave, stderr=slave, env=env, cwd=str(workspace), start_new_session=True,
    )
    os.close(slave)
    output = bytearray()
    events = []
    answered = []
    started = time.monotonic()

    def elapsed():
        return f"{time.monotonic() - started:.2f}s"

    def pump(seconds):
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            if select.select([master], [], [], 0.02)[0]:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    return
                output.extend(chunk)
                if xtversion and not answered and b"\x1b[>0q" in output:
                    answered.append(True)
                    os.write(master, b"\x1bP>|" + xtversion.encode() + b"\x1b\\")
                    events.append(f"answered XTVERSION at {elapsed()}")

    def wait_for(needle, seconds, start=0):
        until = time.monotonic() + seconds
        while time.monotonic() < until and process.poll() is None:
            pump(0.1)
            if needle in output[start:]:
                return True
        return False

    exit_code = None
    try:
        if not wait_for(b"Type a prompt", 60):
            raise RuntimeError(f"composer was not drawn: {bytes(output[-1500:])!r}")
        events.append(f"composer drawn at {elapsed()}")
        pump(2.5)
        typed_from = len(output)
        for char in f"/import {bundle}":
            os.write(master, char.encode())
            pump(0.05)
        pump(1.5)
        os.write(master, b"\r")
        events.append(f"typed /import at {elapsed()}")
        if not wait_for(marker, 30, typed_from):
            raise RuntimeError(f"transcript was not rendered: {bytes(output[-1500:])!r}")
        events.append(f"transcript rendered at {elapsed()}")
        pump(3)
        os.kill(process.pid, signal.SIGTERM)
        sent = time.monotonic()
        while process.poll() is None and time.monotonic() - sent < 10:
            pump(0.05)
        exit_code = process.poll()
        events.append(f"SIGTERM -> exit {exit_code} after {time.monotonic() - sent:.2f}s")
        print(json.dumps({"output": base64.b64encode(bytes(output)).decode(), "events": events, "exitCode": exit_code}))
    finally:
        # The CLI leads its own process group; nothing it started may outlive the run.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()
        os.close(master)
