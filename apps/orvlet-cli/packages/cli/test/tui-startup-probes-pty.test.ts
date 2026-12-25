// specs/tui.md "Terminal startup isolation": exercise the source TUI and native renderer in a
// disposable PTY, including shutdown. No bytes are sent to the caller's terminal.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import xterm from "@xterm/headless";

const directory = dirname(fileURLToPath(import.meta.url));
const repository = resolve(directory, "../../../../..");
const fixture = resolve(directory, "fixtures/tui-markdown-links-pty.ts");
const driver = String.raw`
# NODE_NO_WARNINGS: the tsx loader's DEP0205 warning would print to the PTY before the TUI
# enters the alternate screen and move the shell cursor this test checks is restored.
import base64, fcntl, json, os, pty, select, signal, struct, subprocess, sys, tempfile, termios, time
from pathlib import Path
node, repository, fixture, mode = sys.argv[1:]
with tempfile.TemporaryDirectory(prefix="orvlet-startup-probes-") as temporary:
    home = Path(temporary) / "home"
    workspace = Path(temporary) / "workspace"
    home.mkdir()
    workspace.mkdir()
    env = dict(PATH=f"/usr/bin:/bin:{Path(node).parent}", HOME=str(home), NODE_NO_WARNINGS="1",
        XDG_CONFIG_HOME=str(home / "config"), XDG_DATA_HOME=str(home / "data"),
        XDG_CACHE_HOME=str(home / "cache"), TERM="xterm-256color",
        TERM_PROGRAM="WezTerm" if mode == "xtversion" else "Apple_Terminal",
        ORVLET_FIXTURE_WORKSPACE=str(workspace))
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 100, 0, 0))
    os.write(slave, b"\x1b[HOriginal shell prompt\x1b[5;17H")
    process = subprocess.Popen([node, "--import", "tsx", fixture], stdin=slave,
        stdout=slave, stderr=slave, env=env, cwd=repository, start_new_session=True)
    os.close(slave)
    output = bytearray()
    answered = False
    def read_output(wait):
        global answered
        if not select.select([master], [], [], wait)[0]:
            return False
        try:
            chunk = os.read(master, 65536)
        except OSError:
            return False
        output.extend(chunk)
        if mode == "xtversion" and not answered and b"\x1b[>0q" in output:
            answered = True
            os.write(master, b"\x1bP>|WezTerm 20240203\x1b\\")
        return bool(chunk)
    try:
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline and process.poll() is None:
            read_output(0.1)
            if b"open item" in output:
                break
        if b"open item" not in output:
            raise RuntimeError(f"TUI did not render: {bytes(output[-1500:])!r}")
        process.terminate()
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            if not read_output(0.1) and process.poll() is not None:
                break
        process.wait(timeout=1)
        print(json.dumps(dict(output=base64.b64encode(output).decode(), code=process.returncode)))
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
        os.close(master)
`;

for (const mode of ["plain", "xtversion"] as const) {
  test(`native capability queries stay inside the TUI and restore the shell (${mode})`, { timeout: 40_000 }, async () => {
    const run = spawnSync("python3", ["-c", driver, process.execPath, repository, fixture, mode], {
      cwd: repository,
      env: { PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 35_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(run.error, undefined, run.error?.message);
    assert.equal(run.status, 0, `PTY failed:\n${run.stdout}\n${run.stderr}`);
    const result = JSON.parse(run.stdout.trim()) as { output: string; code: number };
    assert.equal(result.code, 0, "SIGTERM restores the terminal and exits cleanly");
    const raw = Buffer.from(result.output, "base64").toString("latin1");
    const alternate = raw.indexOf("\x1b[?1049h");
    assert.ok(alternate >= 0, "the full-screen TUI enters the alternate screen");
    const queries = [...raw.matchAll(/\[\?\d+\$p/gu)].filter((query) => raw[query.index - 1] === "\x1b");
    assert.ok(queries.length >= 6, "native capability detection remains enabled");
    for (const query of queries) {
      assert.ok(query.index > alternate, `query ${JSON.stringify(query[0])} follows alternate-screen entry`);
    }
    assert.ok(raw.lastIndexOf("\x1b[?1049l") > queries.at(-1)!.index, "shutdown restores the main screen after probes");
    assert.equal(raw.includes("\x1b]8;"), mode === "xtversion", "capability replies still govern hyperlinks");

    const terminal = new xterm.Terminal({ cols: 100, rows: 40, allowProposedApi: true });
    try {
      await new Promise<void>((done) => terminal.write(raw, done));
      assert.equal(terminal.buffer.active.type, "normal");
      assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), "Original shell prompt");
      assert.equal(terminal.buffer.active.cursorX, 16, "the original shell cursor column is restored");
      assert.equal(terminal.buffer.active.cursorY, 4, "the original shell cursor row is restored");
    } finally {
      terminal.dispose();
    }
  });
}
