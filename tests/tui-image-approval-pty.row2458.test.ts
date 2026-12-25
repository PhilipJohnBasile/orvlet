// Run with: ORVLET_TEST_TUI_PTY=1 pnpm exec tsx --test tests/tui-image-approval-pty.row2458.test.ts
// Row 2458: the production TUI in a real pseudo-terminal. Ctrl+V attaches the macOS pasteboard image as
// `[image #1]`, the prompt reaches the (loopback) model as an image content part, a tool call is held at the
// approval panel (Deny preselected), and allowing it runs the tool. The pasteboard text is saved and restored.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cliBundleAvailable, createTestHome, providerConfig, startFakeModel, type FakeModel, type TestHome } from "./support/headlessServer.ts";
import { startTuiPty, type TuiPty } from "./support/tuiPty.ts";

const enabled = process.env.ORVLET_TEST_TUI_PTY === "1" && cliBundleAvailable && process.platform === "darwin";
// 16x16 red PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGO4IydHEmIY1TCqYfhqAACaMxgQdGu1YAAAAABJRU5ErkJggg==", "base64");

const screenText = (tui: TuiPty) => tui.screen().replace(/\s+/gu, " ");
async function until(tui: TuiPty, pattern: RegExp, timeoutMs = 60_000): Promise<void> {
  const started = Date.now();
  while (!pattern.test(screenText(tui))) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${pattern}.\n${tui.screen().split("\n").filter((l) => l.trim()).join("\n")}`);
    await new Promise((done) => setTimeout(done, 150));
  }
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("real TUI pty: a pasted image reaches the model and a tool waits for approval", { skip: !enabled, timeout: 240_000 }, async (t) => {
  let model: FakeModel | undefined;
  let home: TestHome | undefined;
  let tui: TuiPty | undefined;
  const savedText = execFileSync("pbpaste", { encoding: "utf8" });
  try {
    model = await startFakeModel([
      { toolCall: { id: "call_w", name: "Write", arguments: { file_path: "seen.txt", content: "image received\n" } } },
      { text: ["I received the image and wrote seen.txt."] },
    ]);
    home = await createTestHome(model.port, "orvlet-image-pty-");
    // The loopback model is declared vision-capable, so the image goes to it as pixels, not as a text note.
    const vision = providerConfig(model.port);
    vision.config.modelConfigRules.providerModelRules = [{ providerId: "fixture", modelId: "fixture-model", config: { properties: { inputFormat: { supportsImage: true } } } }] as never;
    await writeFile(join(home.home, ".orvlet", "v2", "provider_config.json"), JSON.stringify(vision));
    const pngPath = join(home.home, "pixel.png");
    await writeFile(pngPath, PNG);
    execFileSync("osascript", ["-e", `set the clipboard to (read (POSIX file "${pngPath}") as «class PNGf»)`]);

    tui = startTuiPty({ env: home.env, cwd: home.workspace });
    await until(tui, /Type a prompt/u);
    tui.write("\u0016");
    await until(tui, /\[image #1\]/u, 20_000);
    tui.write("describe this picture");
    await pause(300);
    tui.write("\r");

    await until(tui, /Approval required: Write/u);
    assert.ok(!existsSync(join(home.workspace, "seen.txt")), "the tool did not run before approval");
    const first = JSON.stringify(model.turnRequests[0]);
    assert.match(first, /"type":"image_url"|"type":"image"/u, "the model request carries an image part");
    assert.ok(first.includes("data:image/png;base64") || first.includes('"image"'), "the image bytes are inline");

    tui.write("\u001b[A"); // Up from Deny to Allow once
    await pause(200);
    tui.write("\r");
    await until(tui, /I received the image and wrote seen\.txt\./u);
    assert.equal(await readFile(join(home.workspace, "seen.txt"), "utf8"), "image received\n");
    t.diagnostic(`model turns: ${model.turnRequests.length}`);
  } finally {
    execFileSync("pbcopy", { input: savedText });
    tui?.kill();
    await model?.close();
    await home?.cleanup();
  }
});
