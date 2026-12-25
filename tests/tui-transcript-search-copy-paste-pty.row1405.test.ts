// Run with: ORVLET_TEST_TUI_PTY=1 pnpm exec tsx --test tests/tui-transcript-search-copy-paste-pty.row1405.test.ts
// specs/tui.md, "Transcript search, copy on select and paste", proven in a real pseudo-terminal
// (ledger row 1405): the built CLI bundle runs under node-pty with a headless terminal emulator; a
// scripted loopback model answers, Ctrl+F searches the transcript, a native SGR mouse drag selects
// text and the selection is copied on release through both the OSC 52 clipboard sequence and the
// native clipboard command, and a native SGR right click pastes the clipboard text into the prompt.
// The native clipboard commands are fixture shims on PATH (pbpaste/pbcopy backed by files), so the
// user's real pasteboard is never read or overwritten.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cliBundleAvailable, createTestHome, startFakeModel, type FakeModel, type TestHome } from "./support/headlessServer.ts";
import { startTuiPty, type TuiPty } from "./support/tuiPty.ts";

const enabled = process.env.ORVLET_TEST_TUI_PTY === "1" && cliBundleAvailable;
const MARKER = "The zebra runs at dawn and the needle hides in the haystack.";
const PASTE = "pasted from the OS clipboard";

function screenRows(tui: TuiPty): string[] {
  return tui.screen().split("\n");
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 45_000): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out: ${label}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function submit(tui: TuiPty, text: string): Promise<void> {
  tui.write(text);
  await new Promise((done) => setTimeout(done, 250));
  tui.write("\r");
}

/** A native SGR mouse sequence (button, 1-based column and row, press/motion/release). */
function sgr(button: number, column: number, row: number, release = false): string {
  return `\x1b[<${button};${Math.max(1, column)};${Math.max(1, row)}${release ? "m" : "M"}`;
}

function decodeOsc52(raw: string): string[] {
  const decoded: string[] = [];
  for (const match of raw.matchAll(/\u001b\]52;[a-z]?;([A-Za-z0-9+/=]+)(?:\u0007|\u001b\\)/gu)) {
    decoded.push(Buffer.from(match[1]!, "base64").toString("utf8"));
  }
  return decoded;
}

test("real TUI pty: Ctrl+F search, mouse selection copies, right click pastes", { skip: !enabled, timeout: 240_000 }, async () => {
  let model: FakeModel | undefined;
  let home: TestHome | undefined;
  let tui: TuiPty | undefined;
  try {
    model = await startFakeModel([{ text: [MARKER] }]);
    home = await createTestHome(model.port, "orvlet-tui-1405-");
    const bin = join(home.home, "fake-clipboard-bin");
    const copiedFile = join(home.home, "copied.txt");
    const readCountFile = join(home.home, "reads.txt");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "pbcopy"), `#!/bin/sh\ncat > "${copiedFile}"\n`);
    await writeFile(join(bin, "pbpaste"), `#!/bin/sh\nprintf '%s' '${PASTE}'\nprintf 'read\\n' >> "${readCountFile}"\n`);
    await chmod(join(bin, "pbcopy"), 0o755);
    await chmod(join(bin, "pbpaste"), 0o755);
    const env = { ...home.env, PATH: `${bin}:${home.env.PATH ?? ""}` };

    tui = startTuiPty({ env, cwd: home.workspace, cols: 140, rows: 40 });
    await waitUntil(() => /Type a prompt/u.test(tui!.screen()), "the prompt", 60_000);
    await submit(tui, "tell me about the zebra");
    await waitUntil(() => screenRows(tui!).some((line) => line.includes("The zebra runs at dawn")), "the model answer", 90_000);
    assert.match(tui.raw(), /\u001b\[\?(?:1000|1002|1003|1006)[hl]/u, "the TUI enabled terminal mouse reporting");
    const requestsAfterAnswer = model.turnRequests.length;

    // Ctrl+F opens the transcript search; typing finds the one matching turn.
    tui.write("\u0006");
    await waitUntil(() => /Search transcript/u.test(tui.screen()), "the transcript search bar");
    tui.write("haystack");
    await waitUntil(() => /1 of 1/u.test(tui.screen()), "one search match", 30_000);
    assert.ok(screenRows(tui).some((line) => line.includes("The zebra runs at dawn")), "the match is scrolled into view");
    tui.write("\u001b");
    await waitUntil(() => !/Search transcript/u.test(tui.screen()), "the search bar closed by Esc");

    // A native mouse drag over the answer selects it and copies on release.
    await waitUntil(() => screenRows(tui!).some((line) => line.includes("The zebra runs at dawn")), "the answer row for selection");
    const rows = screenRows(tui);
    const rowIndex = rows.findIndex((line) => line.includes("The zebra runs at dawn"));
    const column = rows[rowIndex]!.indexOf("The zebra runs at dawn") + 1;
    tui.write(sgr(35, column, rowIndex + 1));
    tui.write(sgr(0, column, rowIndex + 1));
    tui.write(sgr(32, column + 12, rowIndex + 1));
    tui.write(sgr(0, column + 12, rowIndex + 1, true));
    await waitUntil(() => decodeOsc52(tui!.raw()).some((text) => /zebra/iu.test(text)), "the OSC 52 copy of the selection", 20_000);
    const osc52 = decodeOsc52(tui.raw()).filter((text) => /zebra/iu.test(text));
    assert.ok(osc52.length >= 1, `copied text reached the terminal clipboard: ${JSON.stringify(osc52)}`);
    await waitUntil(async () => (await readFile(copiedFile, "utf8").catch(() => "")).length > 0, "the native clipboard writer", 20_000);
    const nativeCopy = await readFile(copiedFile, "utf8");
    assert.match(nativeCopy, /zebra/iu, `the native clipboard command received the selection: ${JSON.stringify(nativeCopy)}`);
    assert.equal(await readFile(readCountFile, "utf8").catch(() => ""), "", "the clipboard is not read before a right click");

    // A native right click pastes the clipboard text into the prompt.
    tui.write(sgr(2, 10, rowIndex + 1));
    tui.write(sgr(2, 10, rowIndex + 1, true));
    await waitUntil(() => tui!.screen().includes(PASTE), "the pasted clipboard text in the prompt", 20_000);
    assert.equal((await readFile(readCountFile, "utf8")).trim(), "read", "exactly one clipboard read for the right click");
    assert.equal(model.turnRequests.length, requestsAfterAnswer, "search, copy and paste never reached the model");
  } finally {
    tui?.kill();
    await home?.cleanup();
    await model?.close();
  }
});
