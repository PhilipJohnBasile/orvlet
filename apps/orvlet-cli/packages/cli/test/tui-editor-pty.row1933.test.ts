// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-editor-pty.row1933.test.ts
// Row 1933: the real renderer releases the terminal around the external editor and repaints with the edited
// draft; the editor receives the draft plus the last response as commented-out lines, and gets none of the
// UI's escape sequences. A disposable PTY; a headless xterm replays what the user would see.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import xterm from "@xterm/headless";

const directory = dirname(fileURLToPath(import.meta.url));
const repository = resolve(directory, "../../../../..");
const fixture = resolve(directory, "fixtures/tui-editor-pty.ts");
const editor = resolve(directory, "fixtures/fake-editor.mjs");
const driver = String.raw`
import base64, fcntl, json, os, pty, select, signal, struct, subprocess, sys, tempfile, termios, time
from pathlib import Path
node, repository, fixture, editor = sys.argv[1:]
with tempfile.TemporaryDirectory(prefix="orvlet-editor-pty-") as temporary:
    home = Path(temporary) / "home"; workspace = Path(temporary) / "workspace"
    home.mkdir(); workspace.mkdir()
    record = Path(temporary) / "editor-saw.txt"
    env = dict(PATH=f"/usr/bin:/bin:{Path(node).parent}", HOME=str(home), TERM="xterm-256color",
        ORVLET_FIXTURE_WORKSPACE=str(workspace), VISUAL=f'"{node}" "{editor}"',
        FAKE_EDITOR_RECORD=str(record), FAKE_EDITOR_APPEND="typed in the editor\n")
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
    process = subprocess.Popen([node, "--import", "tsx", fixture], stdin=slave, stdout=slave, stderr=slave,
        env=env, cwd=repository, start_new_session=True)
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
        wait_for(b"EDITOR_FIXTURE_TRANSCRIPT", 0)
        time.sleep(0.5)
        os.write(master, b"base draft")
        wait_for(b"base draft", 0)
        time.sleep(0.5)
        for _ in range(10): pump(0.05)
        marks["before_editor"] = len(output)
        os.write(master, b"\x07")
        wait_for(b"\x1b[?1049h", marks["before_editor"])
        time.sleep(1.5)
        for _ in range(10): pump(0.05)
        marks["after_editor"] = len(output)
        process.terminate()
        deadline = time.monotonic() + 10
        while process.poll() is None and time.monotonic() < deadline: pump(0.1)
        print(json.dumps(dict(output=base64.b64encode(bytes(output)).decode(), marks=marks,
            saw=record.read_text() if record.exists() else None, code=process.returncode)))
    finally:
        if process.poll() is None:
            try: os.killpg(process.pid, signal.SIGKILL)
            except OSError: pass
            process.wait()
        os.close(master)
`;

async function replay(raw: string) {
  const terminal = new xterm.Terminal({ cols: 100, rows: 30, allowProposedApi: true });
  await new Promise<void>((done) => terminal.write(raw, done));
  const buffer = terminal.buffer.active;
  const lines = Array.from({ length: 30 }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? "");
  terminal.dispose();
  return { type: buffer.type, text: lines.join("\n") };
}

test("Ctrl+G releases the screen for the editor, shows it the last response, and repaints with the edit", { timeout: 120_000 }, async () => {
  const run = spawnSync("python3", ["-c", driver, process.execPath, repository, fixture, editor], {
    cwd: repository,
    env: { PATH: process.env.PATH },
    encoding: "utf8",
    timeout: 110_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.status, 0, `PTY failed:\n${run.stdout}\n${run.stderr}`);
  const result = JSON.parse(run.stdout.trim()) as { output: string; marks: Record<string, number>; saw: string | null; code: number };
  const bytes = Buffer.from(result.output, "base64");
  const during = bytes.subarray(result.marks.before_editor!, result.marks.after_editor!).toString("latin1");
  assert.ok(during.includes("\x1b[?1049l"), "the alternate screen is released before the editor runs");
  assert.ok(during.lastIndexOf("\x1b[?1049h") > during.indexOf("\x1b[?1049l"), "and re-entered afterwards");
  assert.equal(
    result.saw,
    "base draft\n\n# Agent's last response (commented out; these lines are removed when you save and close):\n# EDITOR_FIXTURE_TRANSCRIPT the agent said this\n",
    "the editor received the draft and the commented last response, as a plain file",
  );
  const shown = await replay(bytes.subarray(0, result.marks.after_editor!).toString("utf8"));
  assert.equal(shown.type, "alternate");
  assert.match(shown.text, /base draft/u);
  assert.match(shown.text, /typed in the editor/u);
  assert.doesNotMatch(shown.text, /Agent's last response/u, "the commented block never reaches the composer");
  assert.equal(result.code, 0, "the UI still exits cleanly afterwards");
});
