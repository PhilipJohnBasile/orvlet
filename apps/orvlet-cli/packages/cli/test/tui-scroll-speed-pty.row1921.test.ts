// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-scroll-speed-pty.row1921.test.ts
// Row 1921 (specs/tui-v537-cli-refresh.md): the `scrollSpeed` setting changes how far real mouse-wheel events
// scroll the full-screen transcript. The real renderer in a disposable PTY receives the same SGR wheel
// events at two speeds; a headless xterm shows which transcript rows are visible afterwards.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import xterm from "@xterm/headless";

const directory = dirname(fileURLToPath(import.meta.url));
const repository = resolve(directory, "../../../../..");
const fixture = resolve(directory, "fixtures/tui-scroll-pty.ts");
const driver = String.raw`
import base64, fcntl, json, os, pty, select, signal, struct, subprocess, sys, tempfile, termios, time
from pathlib import Path
node, repository, fixture, speed, notches = sys.argv[1:]
with tempfile.TemporaryDirectory(prefix="orvlet-scroll-") as temporary:
    home = Path(temporary) / "home"; workspace = Path(temporary) / "workspace"
    home.mkdir(); workspace.mkdir()
    env = dict(PATH=f"/usr/bin:/bin:{Path(node).parent}", HOME=str(home), TERM="xterm-256color",
        ORVLET_FIXTURE_WORKSPACE=str(workspace), ORVLET_FIXTURE_SCROLL_SPEED=speed)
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
        raise RuntimeError(f"never saw {needle!r}: {bytes(output[start:][-600:])!r}")
    try:
        wait_for(b"SCROLLROW", 0)
        time.sleep(2.0)
        for _ in range(10): pump(0.05)
        for _ in range(int(notches)):
            os.write(master, b"\x1b[<64;50;10M")   # wheel up at column 50, row 10
            time.sleep(0.25)
            pump(0.05)
        time.sleep(0.8)
        for _ in range(10): pump(0.05)
        mark = len(output)
        process.terminate()
        deadline = time.monotonic() + 8
        while process.poll() is None and time.monotonic() < deadline: pump(0.1)
        print(json.dumps(dict(output=base64.b64encode(bytes(output)).decode(), mark=mark)))
    finally:
        if process.poll() is None:
            try: os.killpg(process.pid, signal.SIGKILL)
            except OSError: pass
            process.wait()
        os.close(master)
`;

async function visibleRows(speed: number, notches: number): Promise<number[]> {
  const run = spawnSync("python3", ["-c", driver, process.execPath, repository, fixture, String(speed), String(notches)], {
    cwd: repository,
    env: { PATH: process.env.PATH },
    encoding: "utf8",
    timeout: 100_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.status, 0, `PTY failed:\n${run.stdout}\n${run.stderr}`);
  const result = JSON.parse(run.stdout.trim()) as { output: string; mark: number };
  const terminal = new xterm.Terminal({ cols: 100, rows: 30, allowProposedApi: true });
  const bytes = Buffer.from(result.output, "base64");
  // Everything up to the point just before the process was told to quit: the last full screen.
  await new Promise<void>((done) => terminal.write(bytes.subarray(0, result.mark).toString("utf8"), done));
  const buffer = terminal.buffer.active;
  const numbers: number[] = [];
  for (let row = 0; row < 30; row += 1) {
    const match = /SCROLLROW (\d{3})/u.exec(buffer.getLine(row)?.translateToString(true) ?? "");
    if (match) numbers.push(Number(match[1]));
  }
  terminal.dispose();
  return numbers;
}

test("a higher scrollSpeed scrolls the transcript further for the same wheel events", { timeout: 240_000 }, async () => {
  const baseline = await visibleRows(1, 0);
  assert.equal(Math.max(...baseline), 200, "without scrolling the bottom of the transcript is shown");
  const slow = await visibleRows(1, 12);
  const fast = await visibleRows(4, 12);
  const movedSlow = Math.max(...baseline) - Math.max(...slow);
  const movedFast = Math.max(...baseline) - Math.max(...fast);
  console.log(`scroll distance in transcript messages for 12 wheel events: speed 1 -> ${movedSlow}, speed 4 -> ${movedFast}`);
  assert.ok(movedSlow > 0, `twelve wheel events scroll at speed 1 (moved ${movedSlow})`);
  assert.ok(movedFast >= movedSlow * 2.5 && movedFast <= movedSlow * 5.5, `speed 4 scrolls about four times as far (slow ${movedSlow}, fast ${movedFast})`);
});
