// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-suspend-pty.row1917.test.ts
// Row 1917 (specs/tui-v537-cli-refresh.md): Ctrl+Z suspends the TUI to the shell and `fg` restores it with the
// screen and cursor intact. A real interactive bash with job control runs the source TUI and its native
// renderer in a disposable PTY; a headless xterm replays the bytes to check what the user would see.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import xterm from "@xterm/headless";

const directory = dirname(fileURLToPath(import.meta.url));
const repository = resolve(directory, "../../../../..");
const fixture = resolve(directory, "fixtures/tui-suspend-pty.ts");
const driver = String.raw`
import base64, fcntl, json, os, pty, select, signal, struct, subprocess, sys, tempfile, termios, time
from pathlib import Path
node, repository, fixture = sys.argv[1:]
with tempfile.TemporaryDirectory(prefix="orvlet-suspend-") as temporary:
    home = Path(temporary) / "home"; workspace = Path(temporary) / "workspace"
    home.mkdir(); workspace.mkdir()
    env = dict(PATH=f"/usr/bin:/bin:{Path(node).parent}", HOME=str(home), TERM="xterm-256color",
        PS1="SHELLPROMPT$ ", ORVLET_FIXTURE_WORKSPACE=str(workspace))
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
    shell = subprocess.Popen(["/bin/bash", "--noprofile", "--norc", "-i"], stdin=slave, stdout=slave, stderr=slave,
        env=env, cwd=repository, start_new_session=True,
        preexec_fn=lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0))
    os.close(slave)
    output = bytearray()
    def pump(wait=0.1):
        if not select.select([master], [], [], wait)[0]: return
        try: chunk = os.read(master, 65536)
        except OSError: return
        output.extend(chunk)
    def wait_for(needle, start, seconds=40):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if needle in output[start:]: return True
            pump()
        raise RuntimeError(f"never saw {needle!r}: {bytes(output[start:][-1200:])!r}")
    marks = {}
    try:
        wait_for(b"SHELLPROMPT$ ", 0)
        os.write(master, f"{node} --import tsx {fixture}\n".encode())
        wait_for(b"SUSPEND_FIXTURE_TRANSCRIPT", 0)
        time.sleep(1.0)
        for _ in range(10): pump(0.05)
        marks["before_suspend"] = len(output)
        os.write(master, b"\x1a")
        wait_for(b"Stopped", marks["before_suspend"])
        wait_for(b"SHELLPROMPT$ ", marks["before_suspend"] + 1)
        for _ in range(5): pump(0.05)
        marks["suspended"] = len(output)
        os.write(master, b"fg\n")
        wait_for(b"\x1b[?1049h", marks["suspended"])
        wait_for(b"SUSPEND_FIXTURE_TRANSCRIPT", marks["suspended"])
        time.sleep(1.0)
        for _ in range(10): pump(0.05)
        marks["resumed"] = len(output)
        os.write(master, b"\x03"); time.sleep(0.3); os.write(master, b"\x03")
        wait_for(b"SHELLPROMPT$ ", marks["resumed"])
        os.write(master, b"exit\n")
        deadline = time.monotonic() + 10
        while shell.poll() is None and time.monotonic() < deadline: pump(0.1)
        print(json.dumps(dict(output=base64.b64encode(bytes(output)).decode(), marks=marks)))
    finally:
        if shell.poll() is None:
            try: os.killpg(shell.pid, signal.SIGKILL)
            except OSError: pass
            shell.wait()
        os.close(master)
`;

async function replay(raw: string) {
  const terminal = new xterm.Terminal({ cols: 100, rows: 30, allowProposedApi: true });
  await new Promise<void>((done) => terminal.write(raw, done));
  const buffer = terminal.buffer.active;
  const lines = Array.from({ length: 30 }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? "");
  const snapshot = { type: buffer.type, lines, cursorX: buffer.cursorX, cursorY: buffer.cursorY };
  terminal.dispose();
  return snapshot;
}

test("Ctrl+Z returns to the shell with its screen, and fg brings the UI back unchanged", { timeout: 150_000 }, async () => {
  const run = spawnSync("python3", ["-c", driver, process.execPath, repository, fixture], {
    cwd: repository,
    env: { PATH: process.env.PATH },
    encoding: "utf8",
    timeout: 140_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.status, 0, `PTY failed:\n${run.stdout}\n${run.stderr}`);
  const result = JSON.parse(run.stdout.trim()) as { output: string; marks: Record<string, number> };
  const bytes = Buffer.from(result.output, "base64");
  const upTo = (mark: number) => bytes.subarray(0, mark).toString("utf8");

  const before = await replay(upTo(result.marks.before_suspend!));
  assert.equal(before.type, "alternate", "the UI is on the alternate screen before Ctrl+Z");
  assert.ok(before.lines.some((line) => line.includes("SUSPEND_FIXTURE_TRANSCRIPT")));

  const suspended = await replay(upTo(result.marks.suspended!));
  assert.equal(suspended.type, "normal", "the shell's own screen is back while suspended");
  assert.ok(suspended.lines.some((line) => line.includes("Stopped")), "the shell reports the stopped job");
  assert.ok(suspended.lines.some((line) => line.includes("SHELLPROMPT$")), "the shell prompt is usable");
  assert.ok(!suspended.lines.some((line) => line.includes("SUSPEND_FIXTURE_TRANSCRIPT")), "the UI's screen is gone from the shell view");

  const resumed = await replay(upTo(result.marks.resumed!));
  assert.equal(resumed.type, "alternate", "fg re-enters the alternate screen");
  assert.deepEqual(resumed.lines, before.lines, "the screen is repainted exactly as it was");
  assert.deepEqual([resumed.cursorX, resumed.cursorY], [before.cursorX, before.cursorY], "the cursor is where it was");

  const final = await replay(bytes.toString("utf8"));
  assert.equal(final.type, "normal", "quitting restores the shell screen");
});
