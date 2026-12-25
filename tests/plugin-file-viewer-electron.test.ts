// Run with ORVLET_RUN_PLUGIN_VIEWER_ELECTRON=1 pnpm exec tsx --test tests/plugin-file-viewer-electron.test.ts
// Opt-in source-built Electron acceptance: local scripted provider, temporary home and plugin, and
// a real preview click through the actual artifact sandbox. No downloaded plugin or live service.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { join } from "node:path";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = join(root, "tests/fixtures/plugin-file-viewer-ui.mjs");
const enabled = process.env.ORVLET_RUN_PLUGIN_VIEWER_ELECTRON === "1";

test(
  "plugin file viewer opens from PreviewPane in the isolated sandbox and releases its guest on close",
  { skip: !enabled, timeout: 300_000 },
  async () => {
    const result = await execFileAsync(process.execPath, ["--import", "tsx", fixture], {
      cwd: root,
      env: process.env,
      timeout: 270_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    assert.match(result.stdout, /PLUGIN_FILE_VIEWER_ACCEPTANCE_PASS/u);
    console.log(result.stdout.trim());
  },
);
