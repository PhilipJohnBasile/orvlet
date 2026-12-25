// Run with: ORVLET_TEST_TUI_PTY=1 ORVLET_RECEIPT_ROOT=<dir> pnpm exec tsx --test tests/vim-bracket-match-tui-pty.row2477.test.ts
// Needs the built CLI bundle. A real pseudo-terminal session of the production TUI (node-pty, isolated
// HOME, scripted loopback model, headless terminal emulator reading what is drawn) for the Vim `%`
// motion of specs/tui.md: `%` jumps to the matching bracket (forward, backward, nested) and `d%`
// deletes through it. Each check types a draft, uses the motion and reads the draft from the screen.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cliBundleAvailable, createTestHome, startFakeModel, type FakeModel, type TestHome } from "./support/headlessServer.ts";
import { startTuiPty, type TuiPty } from "./support/tuiPty.ts";

const enabled = process.env.ORVLET_TEST_TUI_PTY === "1" && cliBundleAvailable;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The bottom of the screen, where the input pane is drawn, as one string. */
function bottom(tui: TuiPty): string {
  return tui.screen().split("\n").filter((line) => line.trim()).slice(-14).join("\n");
}

async function keys(tui: TuiPty, data: string): Promise<void> {
  for (const char of data) {
    tui.write(char);
    await pause(60);
  }
  await pause(250);
}

async function until(tui: TuiPty, pattern: RegExp, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (!pattern.test(bottom(tui))) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${pattern}.\n${bottom(tui)}`);
    await pause(150);
  }
}

test("real TUI pty: Vim % jumps to the matching bracket and d% deletes through it", { skip: !enabled, timeout: 180_000 }, async () => {
  let model: FakeModel | undefined;
  let home: TestHome | undefined;
  let tui: TuiPty | undefined;
  const steps: Array<{ name: string; keys: string; expectedDraft: string; drawn: string }> = [];
  try {
    model = await startFakeModel([{ text: "unused" }]);
    home = await createTestHome(model.port, "orvlet-vim-pty-");
    tui = startTuiPty({ env: home.env, cwd: home.workspace });
    await until(tui, /Type a prompt/u, 60_000);
    await keys(tui, "/vim on");
    tui.write("\r");
    await until(tui, /Vim mode.*on|INSERT/iu);
    const run = async (name: string, draft: string, motion: string, expected: string, sentinel: RegExp) => {
      await keys(tui!, `${draft}`);
      tui!.write("\u001b");
      await pause(300);
      await until(tui!, /NORMAL/u);
      await keys(tui!, motion);
      await until(tui!, sentinel);
      steps.push({ name, keys: `${draft} <Esc> ${motion}`, expectedDraft: expected, drawn: bottom(tui!) });
      // Clear the draft and return to insert mode for the next case.
      await keys(tui!, "ddi");
    };
    // Forward from the first bracket: % lands on ")" and x removes it (the "(" stays).
    await run("forward jump", "p(q[r]s)t", "0%x", "p(q[r]st", /p\(q\[r\]st/u);
    // Backward: from ")" % lands on "(" and x removes it.
    await run("backward jump", "u(v[w]x)y", "$h%x", "uv[w]x)y", /uv\[w\]x\)y/u);
    // Nested: from "[" % lands on "]" and x removes it, leaving the outer pair alone.
    await run("nested jump", "a(b[c]d)e", "0lll%x", "a(b[cd)e", /a\(b\[cd\)e/u);
    // d% deletes from the cursor through the matching bracket.
    await run("d% deletes through the match", "kk(ll)mm", "0d%", "mm", /║ mm\s+║/u);
    // No match leaves the cursor: x then deletes the first character.
    await run("no match leaves the cursor", "zz(yy", "0%x", "z(yy", /║ z\(yy\s+║/u);
    assert.equal(steps.length, 5);
    const root = process.env.ORVLET_RECEIPT_ROOT;
    if (root) {
      await mkdir(join(root, "2477"), { recursive: true });
      await writeFile(join(root, "2477", "cli-run.json"), `${JSON.stringify({ row: 2477, bundle: "apps/orvlet-cli/packages/cli/dist/orvlet.cjs", terminal: "node-pty 140x45, xterm-headless screen", steps }, null, 1)}\n`);
    }
  } finally {
    tui?.kill();
    await model?.close();
    await home?.cleanup();
  }
});
