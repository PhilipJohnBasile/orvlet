// Row 2772, terminal half (specs/attachment-saved-files.md): the production TUI in a pty pastes a
// clipboard image; the runtime saves it under the task's own data folder and names its path in the
// turn, and the model's Read of exactly that path completes with NO approval panel (the task's
// attachment folder is exempt), while the file is outside the user's project.
// Run with: ORVLET_TEST_TUI_PTY=1 pnpm exec tsx --test tests/tui-attachment-read-no-prompt-pty.row2772.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cliBundleAvailable, createTestHome, startFakeModel, type FakeModel, type TestHome } from "./support/headlessServer.ts";
import { startTuiPty, type TuiPty } from "./support/tuiPty.ts";

const enabled = process.env.ORVLET_TEST_TUI_PTY === "1" && cliBundleAvailable && process.platform === "darwin";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const SAVED_PATH = /(\/[^\s"']*image-cache\/[^\s"']*\.png)/u;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

function screenText(tui: TuiPty): string {
  return tui.screen().split("\n").map((line) => line.trim()).filter(Boolean).join(" ").replace(/\s+/gu, " ");
}

async function until(tui: TuiPty, pattern: RegExp, timeoutMs = 60_000): Promise<void> {
  const started = Date.now();
  while (!pattern.test(screenText(tui))) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timed out waiting for ${pattern}.\n${tui.screen().split("\n").filter((line) => line.trim()).join("\n")}`);
    }
    await pause(150);
  }
}

test("real TUI pty: a pasted image is saved under the task folder and its Read needs no approval", { skip: !enabled, timeout: 240_000 }, async (t) => {
  let model: FakeModel | undefined;
  let home: TestHome | undefined;
  let tui: TuiPty | undefined;
  const savedText = execFileSync("pbpaste", { encoding: "utf8" });
  try {
    let savedPath = "";
    let readRequested = false;
    model = await startFakeModel(
      [{ text: ["The attachment read finished."] }],
      {
        respond: (body: { messages?: Array<{ role?: string; content?: unknown }> }) => {
          const text = JSON.stringify(body.messages ?? []);
          const found = text.match(SAVED_PATH);
          if (found && !savedPath) savedPath = found[1]!;
          const hasToolResult = (body.messages ?? []).some((message) => message.role === "tool");
          if (savedPath && !hasToolResult && !readRequested) {
            readRequested = true;
            return { toolCall: { id: "read-attachment", name: "Read", arguments: { file_path: savedPath } } };
          }
          return { text: ["The attachment read finished."] };
        },
      },
    );
    home = await createTestHome(model.port, "orvlet-attach-pty-");
    await writeFile(
      join(home.home, ".orvlet", "cli", "command-sandbox.json"),
      JSON.stringify({ version: 1, default: { mode: "workspace-write", network: "off", autoApprove: false } }),
    );
    const pngPath = join(home.home, "pixel.png");
    await writeFile(pngPath, PNG);
    execFileSync("osascript", ["-e", `set the clipboard to (read (POSIX file "${pngPath}") as «class PNGf»)`]);
    tui = startTuiPty({ env: home.env, cwd: home.workspace });
    await until(tui, /Type a prompt/u);
    tui.write("\u0016");
    await until(tui, /\[image #1\]/u, 20_000);
    tui.write("read the attached image file");
    await pause(300);
    tui.write("\r");
    await until(tui, /The attachment read finished\./u, 120_000);
    assert.ok(savedPath, "the turn named the saved attachment path");
    assert.ok(savedPath.startsWith(join(home.home, ".orvlet", "cli", "image-cache")), `saved under the task folder: ${savedPath}`);
    assert.ok(!savedPath.startsWith(home.workspace), "not in the user's project");
    assert.ok((await stat(savedPath)).isFile(), "a real file");
    assert.deepEqual(await readFile(savedPath), PNG, "the saved bytes are the pasted image");
    assert.ok(!/Approval required: Read/u.test(tui.text()), "the Read of the saved attachment asked nothing");
    t.diagnostic(`saved ${savedPath}`);
    console.log(`ok - the pasted image was saved at ${savedPath} and Read ran without an approval`);
  } finally {
    execFileSync("pbcopy", { input: savedText });
    tui?.kill();
    await model?.close().catch(() => undefined);
    await home?.cleanup().catch(() => undefined);
  }
});
