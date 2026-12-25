// Opt-in source Electron acceptance. It uses a disposable home, local scripted provider and
// localhost page; rows 1362, 78, 94 and 421 each write a separate receipt.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { join } from "node:path";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = join(root, "tests/fixtures/grouped-desktop-parity-ui.mjs");
const enabled = process.env.ORVLET_RUN_GROUPED_DESKTOP_ELECTRON === "1";

test(
  "grouped local Electron acceptance covers plugin viewer, quick chat, Browser and dock persistence",
  { skip: !enabled, timeout: 600_000 },
  async () => {
    const result = await execFileAsync(process.execPath, ["--import", "tsx", fixture], {
      cwd: root,
      env: process.env,
      timeout: 570_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.match(result.stdout, /"passed": true/u);
    console.log(result.stdout.trim());
  },
);
