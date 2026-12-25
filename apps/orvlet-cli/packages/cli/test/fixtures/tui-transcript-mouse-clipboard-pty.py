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
import tempfile
import termios
import time
import unicodedata

marker = "TARGET_UNIQUE_SELECTION"


def cell_for_occurrence(output: bytes, needle: bytes, *, last: bool = False) -> tuple[int, int]:
    matches = list(re.finditer(re.escape(needle), output))
    marker_at = matches[-1].start() if last and matches else matches[0].start() if matches else -1
    if marker_at < 0:
        raise AssertionError("transcript marker is absent from PTY output")
    cursor_matches = list(re.finditer(rb"\x1b\[(\d+);(\d+)H", output[:marker_at]))
    if not cursor_matches:
        raise AssertionError("no terminal cursor-position report before transcript marker")
    cursor = cursor_matches[-1]
    prefix = output[cursor.end() : marker_at]
    prefix = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", prefix)
    text = prefix.decode("utf-8", "replace")
    width = sum(
        0
        if unicodedata.combining(char)
        else 2
        if unicodedata.east_asian_width(char) in ("W", "F")
        else 1
        for char in text
    )
    return int(cursor.group(2)) + width, int(cursor.group(1))


def drain(master: int, output: bytearray) -> None:
    while select.select([master], [], [], 0)[0]:
        try:
            output.extend(os.read(master, 65536))
        except OSError:
            break


def read_actions(path: Path) -> list[str]:
    return path.read_text().splitlines()


node, repository = os.sys.argv[1:3]
repository_path = Path(repository)
fixture = repository_path / "apps/orvlet-cli/packages/cli/test/fixtures/tui-transcript-mouse-clipboard-pty.ts"

with tempfile.TemporaryDirectory(prefix="orvlet-tui-transcript-pty-") as temporary:
    root = Path(temporary)
    home = root / "home"
    workspace = root / "workspace"
    fake_bin = root / "bin"
    home.mkdir()
    workspace.mkdir()
    fake_bin.mkdir()
    clipboard = root / "clipboard.txt"
    command_log = root / "clipboard-commands.txt"
    clipboard.write_bytes(b"")
    command_log.write_bytes(b"")

    pbcopy = fake_bin / "pbcopy"
    pbcopy.write_text(
        "#!/bin/sh\n"
        "/bin/cat > \"$ORVLET_TEST_CLIPBOARD\"\n"
        "printf 'pbcopy\\n' >> \"$ORVLET_TEST_COMMANDS\"\n"
    )
    pbcopy.chmod(0o755)
    pbpaste = fake_bin / "pbpaste"
    pbpaste.write_text(
        "#!/bin/sh\n"
        "printf 'pbpaste\\n' >> \"$ORVLET_TEST_COMMANDS\"\n"
        "/bin/cat \"$ORVLET_TEST_CLIPBOARD\"\n"
    )
    pbpaste.chmod(0o755)

    env = {key: value for key, value in os.environ.items() if key in ("LANG", "LC_ALL", "TMPDIR")}
    env.update(
        PATH=f"{fake_bin}:/usr/bin:/bin",
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / "config"),
        XDG_DATA_HOME=str(home / "data"),
        XDG_CACHE_HOME=str(home / "cache"),
        TERM="xterm-256color",
        ORVLET_FIXTURE_WORKSPACE=str(workspace),
        ORVLET_TEST_CLIPBOARD=str(clipboard),
        ORVLET_TEST_COMMANDS=str(command_log),
    )

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
    process = subprocess.Popen(
        [node, "--import", "tsx", str(fixture)],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        cwd=repository,
        start_new_session=True,
    )
    os.close(slave)
    output = bytearray()
    try:
        deadline = time.monotonic() + 20
        while process.poll() is None and time.monotonic() < deadline:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    output.extend(os.read(master, 65536))
                except OSError:
                    break
            if marker.encode() in output:
                break
        if marker.encode() not in output:
            raise RuntimeError(f"runTui did not render transcript marker: {bytes(output[-2500:])!r}")

        time.sleep(0.25)
        drain(master, output)
        x_start, y = cell_for_occurrence(bytes(output), marker.encode())
        x_end = x_start + len(marker)  # OpenTUI uses an end-exclusive selection cell.
        if x_start <= 0 or y <= 0 or x_end > 100:
            raise AssertionError(f"derived transcript cells are outside the PTY: {(x_start, y, x_end)!r}")

        for sequence in (
            f"\x1b[<0;{x_start};{y}M",
            f"\x1b[<32;{x_end};{y}M",
            f"\x1b[<0;{x_end};{y}m",
        ):
            os.write(master, sequence.encode())
            time.sleep(0.08)

        deadline = time.monotonic() + 3
        expected_clipboard = marker.encode("utf-8")
        osc52_sequence = f"\x1b]52;c;{base64.b64encode(expected_clipboard).decode()}\x07".encode()
        while time.monotonic() < deadline:
            if select.select([master], [], [], 0.05)[0]:
                try:
                    output.extend(os.read(master, 65536))
                except OSError:
                    break
            if clipboard.read_bytes() == expected_clipboard and osc52_sequence in output:
                break
        if clipboard.read_bytes() != expected_clipboard:
            raise AssertionError(f"production pbcopy helper did not receive the selected text: {clipboard.read_bytes()!r}")
        if osc52_sequence not in output:
            raise AssertionError("production writer did not emit the selected text's OSC52 payload")
        if read_actions(command_log) != ["pbcopy"]:
            raise AssertionError(f"copy must call only the disposable pbcopy stand-in: {read_actions(command_log)!r}")

        for sequence in (f"\x1b[<2;{x_start};{y}M", f"\x1b[<2;{x_start};{y}m"):
            os.write(master, sequence.encode())
            time.sleep(0.05)

        before_paste = len(output)
        pasted_cell = None
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if select.select([master], [], [], 0.05)[0]:
                try:
                    output.extend(os.read(master, 65536))
                except OSError:
                    break
            if read_actions(command_log) == ["pbcopy", "pbpaste"]:
                # The prompt draws the pasted text's first character under the cursor as its
                # own run, so the full marker need not be contiguous in the raw bytes; search
                # only what arrived after the right-click, for the marker or its tail.
                pasted = bytes(output[before_paste:])
                for needle in (marker.encode(), marker[1:].encode()):
                    try:
                        candidate = cell_for_occurrence(pasted, needle, last=True)
                    except AssertionError:
                        continue
                    if candidate[1] != y:
                        pasted_cell = candidate
                        break
                if pasted_cell is not None:
                    break
        actions = read_actions(command_log)
        if actions != ["pbcopy", "pbpaste"]:
            raise AssertionError(f"right-click did not call production pbpaste helper once: {actions!r}")
        if clipboard.read_bytes() != expected_clipboard:
            raise AssertionError("right-click changed the fixture clipboard file")
        if pasted_cell is None:
            raise AssertionError("the selected clipboard text did not appear in the prompt after right-click")

        print(
            json.dumps(
                {
                    "passed": True,
                    "actualTranscriptCell": {"x": x_start, "y": y},
                    "clipboardCommands": actions,
                    "hostClipboard": "not accessed; fake commands and clipboard file lived in a temporary directory",
                    "osc52": "exact UTF-8 base64 payload emitted",
                    "pastedPromptCell": {"x": pasted_cell[0], "y": pasted_cell[1]},
                    "selectedAndPastedText": marker,
                }
            )
        )
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
        os.close(master)
