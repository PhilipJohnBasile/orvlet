// Run with: ORVLET_TEST_TUI_PTY=1 pnpm exec tsx --test tests/secret-display-tui-pty.row1396.test.ts
// Needs the built CLI bundle and TUI package. A real pseudo-terminal session of the production TUI
// (node-pty, an isolated HOME, a scripted loopback model, a headless terminal emulator reading what
// is actually drawn) for specs/secret-display-masking.md: commands, tool output, errors and file
// edits are masked; `/secrets show` shows the complete wrapped warning without revealing or sending
// a prompt; a late second confirmation is refused (real 31-second expiry); two confirmations reveal
// the transcript; `/secrets hide` masks it again; a fresh process starts masked.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cliBundleAvailable, createTestHome, startFakeModel, type FakeModel, type TestHome } from "./support/headlessServer.ts";
import { startTuiPty, type TuiPty } from "./support/tuiPty.ts";

const enabled = process.env.ORVLET_TEST_TUI_PTY === "1" && cliBundleAvailable;
const GITHUB_TOKEN = "ghp_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8";
const PASSWORD = "Zq7xV9mK2pL4wN8t";
const API_KEY = "sk-live-9fA3kD7sQ1xV5bN2mC8zL6wE4rT0yU";
const WARNING = "Masked secrets will be shown in this terminal and its scrollback. Type /secrets show again within 30 seconds to confirm.";

/** The main (left) column of the rendered screen, with wrapped lines joined as a reader sees them. */
function mainColumnText(tui: TuiPty): string {
  return tui
    .screen()
    .split("\n")
    .map((line) => line.slice(0, 100).trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/gu, " ");
}

async function submit(tui: TuiPty, text: string): Promise<void> {
  tui.write(text);
  await new Promise((done) => setTimeout(done, 300));
  tui.write("\r");
}

async function until(tui: TuiPty, pattern: RegExp, timeoutMs = 40_000): Promise<void> {
  const started = Date.now();
  // The main column joins wrapped lines; status notices may also appear in the sidebar.
  while (!pattern.test(mainColumnText(tui)) && !pattern.test(tui.screen().replace(/\s+/gu, " "))) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${pattern}.\n${tui.screen().split("\n").filter((line) => line.trim()).join("\n")}`);
    await new Promise((done) => setTimeout(done, 150));
  }
}

test("real TUI pty: secrets are masked, revealed only by two confirmations, hidden again, and reset in a new process", { skip: !enabled, timeout: 240_000 }, async () => {
  let model: FakeModel | undefined;
  let home: TestHome | undefined;
  let tui: TuiPty | undefined;
  let second: TuiPty | undefined;
  try {
    model = await startFakeModel([
      { toolCall: { id: "call_cmd", name: "Bash", arguments: { command: `echo GITHUB_TOKEN=${GITHUB_TOKEN}`, description: "Print a token" } } },
      { toolCall: { id: "call_err", name: "Bash", arguments: { command: `echo "password=${PASSWORD}" >&2; exit 3`, description: "Fail with a secret" } } },
      { toolCall: { id: "call_write", name: "Write", arguments: { file_path: "settings.env", content: `API_KEY=${API_KEY}\nMODE=test\n` } } },
      { text: ["All three tools ran."] },
    ]);
    home = await createTestHome(model.port, "orvlet-secrets-pty-");
    // Commands run without an approval prompt here: the approval panel deliberately shows the exact
    // unmasked command (specs/secret-display-masking.md, "Not masked"), and this test checks that
    // the transcript never draws a clear value.
    await writeFile(
      join(home.home, ".orvlet", "cli", "command-sandbox.json"),
      JSON.stringify({ version: 1, default: { mode: "workspace-write", network: "off", autoApprove: true } }),
    );
    tui = startTuiPty({ env: home.env, cwd: home.workspace });
    await until(tui, /Type a prompt/u);
    await submit(tui, "run the three tools");
    // The file write asks for approval. The approval panel is the reviewer's view and shows the
    // exact input unmasked by design; the transcript rows drawn before it never held a clear value.
    await until(tui, /Approval required: Write/u);
    for (const secret of [GITHUB_TOKEN, PASSWORD]) {
      assert.ok(!tui.raw().includes(secret), "a clear secret was drawn in the transcript");
    }
    assert.match(mainColumnText(tui), /echo "password=••••••••" >&2; exit 3/u);
    assert.ok(mainColumnText(tui).includes(`API_KEY=${API_KEY}`), "the approval panel shows the exact input");
    tui.write("\u001b[A");
    await new Promise((done) => setTimeout(done, 200));
    tui.write("\u001b[A");
    await new Promise((done) => setTimeout(done, 200));
    tui.write("\r");
    await until(tui, /All three tools ran\./u);

    // Masked while shown after the panel closed.
    const masked = mainColumnText(tui);
    assert.match(masked, /GITHUB_TOKEN=••••••••/u);
    for (const secret of [GITHUB_TOKEN, PASSWORD, API_KEY]) {
      assert.ok(!masked.includes(secret), "a clear secret is on screen before any reveal");
    }
    assert.ok(!tui.raw().includes(GITHUB_TOKEN) && !tui.raw().includes(PASSWORD));
    assert.ok(model.turnRequests.length >= 4, "the model received the real tool exchange");
    const turnsBefore = model.turnRequests.length;

    // First /secrets show: the complete wrapped warning is visible; nothing is revealed or sent.
    await submit(tui, "/secrets show");
    await until(tui, /Masked secrets will be shown in this terminal and its scrollback\./u);
    const warned = mainColumnText(tui);
    assert.ok(warned.includes(WARNING), `the complete warning is visible: ${warned.slice(-600)}`);
    assert.ok(!tui.raw().includes(GITHUB_TOKEN), "the first command did not reveal");
    assert.equal(model.turnRequests.length, turnsBefore, "the reveal command is not a model prompt");

    // A late second confirmation (past the 30-second window) is refused and warns again.
    await new Promise((done) => setTimeout(done, 31_000));
    await submit(tui, "/secrets show");
    await new Promise((done) => setTimeout(done, 2_000));
    assert.ok(mainColumnText(tui).includes(WARNING), "the expired confirmation warns again");
    assert.doesNotMatch(mainColumnText(tui), /Secrets are shown in this transcript/u);
    assert.ok(!tui.raw().includes(GITHUB_TOKEN), "an expired confirmation did not reveal");

    // The second command within the window reveals the transcript.
    await submit(tui, "/secrets show");
    await until(tui, /Secrets are shown in this transcript/u);
    assert.equal(model.turnRequests.length, turnsBefore, "confirmation is not a model prompt");
    await until(tui, new RegExp(`GITHUB_TOKEN=${GITHUB_TOKEN}`, "u"));

    // Hide masks the redrawn transcript again.
    await submit(tui, "/secrets hide");
    await until(tui, /Secrets are masked in this transcript\./u);
    await until(tui, /GITHUB_TOKEN=••••••••/u);
    assert.ok(!mainColumnText(tui).includes(GITHUB_TOKEN), "hide masks the redrawn transcript");
    tui.write("\u0003");
    tui.kill();
    await tui.exited();

    // A fresh TUI process starts masked: a new reveal needs its own confirmation.
    second = startTuiPty({ env: home.env, cwd: home.workspace });
    await until(second, /Type a prompt/u);
    await submit(second, "/secrets show");
    await until(second, /Masked secrets will be shown in this terminal and its scrollback\./u);
    assert.ok(mainColumnText(second).includes(WARNING), "a new process asks again: it starts masked");
    assert.doesNotMatch(second.screen(), /already shown/u);
  } finally {
    tui?.kill();
    second?.kill();
    await model?.close();
    await home?.cleanup();
  }
});

test("pty harness prerequisites are present when enabled", { skip: !enabled }, () => {
  assert.ok(existsSync("apps/orvlet-cli/packages/tui/dist/index.js"));
});
