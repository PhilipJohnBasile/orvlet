import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const repository = resolve(testDirectory, "../../../../..");
const fixture = resolve(testDirectory, "fixtures/tui-transcript-mouse-clipboard-pty.py");

test("production full-screen TUI selection copy and right-click paste round-trip in a PTY", { timeout: 35_000 }, () => {
  const python = spawnSync(
    "python3",
    [fixture, process.execPath, repository],
    {
      cwd: repository,
      encoding: "utf8",
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
        ...(process.env.LC_ALL ? { LC_ALL: process.env.LC_ALL } : {}),
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      },
      maxBuffer: 1024 * 1024,
      timeout: 32_000,
    },
  );
  assert.equal(python.error, undefined, python.error?.message);
  assert.equal(python.status, 0, `PTY fixture failed.\nstdout:\n${python.stdout}\nstderr:\n${python.stderr}`);
  const result = JSON.parse(python.stdout.trim()) as {
    actualTranscriptCell: { x: number; y: number };
    clipboardCommands: string[];
    hostClipboard: string;
    osc52: string;
    passed: boolean;
    selectedAndPastedText: string;
  };
  assert.equal(result.passed, true);
  assert.ok(result.actualTranscriptCell.x > 0 && result.actualTranscriptCell.y > 0);
  assert.deepEqual(result.clipboardCommands, ["pbcopy", "pbpaste"]);
  assert.equal(result.selectedAndPastedText, "TARGET_UNIQUE_SELECTION");
  assert.equal(result.osc52, "exact UTF-8 base64 payload emitted");
  assert.equal(result.hostClipboard, "not accessed; fake commands and clipboard file lived in a temporary directory");
});
