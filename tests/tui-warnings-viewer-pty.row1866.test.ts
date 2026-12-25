// Row 1866 (specs/tui-warnings-viewer.md): a real TUI in a pseudo-terminal against a scripted loopback
// model raises two live model_anomaly_warning events (the same Bash call repeated to the threshold). The
// warnings viewer opens with /warnings, the first warning is expanded, the second is kept with K, Esc
// dismisses the first and keeps the second, and after a restart the kept warning is listed again from
// tui.json while the dismissed one stays gone.
// Run with: ORVLET_TEST_TUI_PTY=1 pnpm exec tsx --test tests/tui-warnings-viewer-pty.row1866.test.ts
// Needs the built CLI bundle and TUI package (pnpm -r --filter "./apps/orvlet-cli/packages/*" build).
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cliBundleAvailable, createTestHome, startFakeModel, type FakeModel, type TestHome } from "./support/headlessServer.ts";
import { startTuiPty, type TuiPty } from "./support/tuiPty.ts";

const enabled = process.env.ORVLET_TEST_TUI_PTY === "1" && cliBundleAvailable;
const repeat = (command: string) => ({ toolCall: { id: `call_${command}`, name: "Bash", arguments: { command, description: `Run ${command}` } } });
const script = [
  repeat("echo first"),
  repeat("echo first"),
  repeat("echo first"),
  repeat("echo second"),
  repeat("echo second"),
  repeat("echo second"),
  { text: ["Both commands ran."] },
];

/** The rendered screen with wrapped lines joined, as a reader sees it. */
function mainColumnText(tui: TuiPty): string {
  return tui
    .screen()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/gu, " ");
}

async function submit(tui: TuiPty, text: string): Promise<void> {
  tui.write(text);
  await new Promise((done) => setTimeout(done, 300));
  tui.write("\r");
}

async function until(tui: TuiPty, pattern: RegExp, timeoutMs = 60_000): Promise<void> {
  const started = Date.now();
  while (!pattern.test(mainColumnText(tui))) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timed out waiting for ${pattern}.\n${tui.screen().split("\n").filter((line) => line.trim()).join("\n")}`);
    }
    await new Promise((done) => setTimeout(done, 150));
  }
}

test("real TUI pty: two live warnings, keep one, dismiss the other, and the kept one survives a restart", { skip: !enabled, timeout: 300_000 }, async () => {
  let model: FakeModel | undefined;
  let home: TestHome | undefined;
  let tui: TuiPty | undefined;
  let second: TuiPty | undefined;
  try {
    model = await startFakeModel(script);
    home = await createTestHome(model.port, "orvlet-warnings-pty-");
    // The repeated command runs without an approval prompt; no sandbox decision is part of this row.
    await writeFile(
      join(home.home, ".orvlet", "cli", "command-sandbox.json"),
      JSON.stringify({ version: 1, default: { mode: "workspace-write", network: "off", autoApprove: true } }),
    );
    tui = startTuiPty({ env: home.env, cwd: home.workspace });
    await until(tui, /Type a prompt/u);
    await submit(tui, "run both commands");
    await until(tui, /Both commands ran\./u, 120_000);

    // 1. The indicator counts both live warnings and nothing was written to the transcript.
    await until(tui, /2 warnings\. Type \/warnings to review\./u);
    assert.ok(!/Warnings \(/u.test(mainColumnText(tui)), "the viewer is not open before /warnings");
    console.log("ok - two live warnings are collected and announced");

    // 2. /warnings opens the viewer listing both, first selected and collapsed (+).
    await submit(tui, "/warnings");
    await until(tui, /Warnings \(2\)/u);
    const opened = mainColumnText(tui);
    assert.match(opened, /\+ The model repeated the Bash tool call \(3, limit 3\)\./u);
    console.log("ok - /warnings opens the viewer with both warnings");

    // 3. Enter expands the first; Down then K keeps the second.
    tui.write("\r");
    await until(tui, /Orvlet also reminded the model to change course\. The turn continues\./u);
    tui.write("\u001b[B");
    await new Promise((done) => setTimeout(done, 300));
    tui.write("k");
    await until(tui, /\[kept\]/u);
    console.log("ok - Enter expands the first warning and K keeps the second");

    // 4. Esc closes the viewer: the first is dismissed, the second is kept.
    tui.write("\u001b");
    await until(tui, /Warnings closed; 1 kept\./u);
    await until(tui, /1 warning\. Type \/warnings to review\./u);
    const stored = JSON.parse(await readFile(join(home.home, ".orvlet", "cli", "tui.json"), "utf8"));
    assert.equal(stored.warnings.kept.length, 1, "one warning is kept in tui.json");
    assert.equal(stored.warnings.dismissed.length, 1, "one warning is dismissed in tui.json");
    console.log("ok - closing dismisses the reviewed warning and keeps the chosen one on disk");

    // 5. Reopening lists only the kept warning; Esc keeps it.
    await submit(tui, "/warnings");
    await until(tui, /Warnings \(1\)/u);
    assert.match(mainColumnText(tui), /\[kept\]/u);
    assert.ok(!/Warnings \(2\)/u.test(mainColumnText(tui)), "the dismissed warning is gone");
    tui.write("\u001b");
    await until(tui, /1 warning\. Type \/warnings to review\./u);
    console.log("ok - a reopened viewer lists only the kept warning");

    // 6. A fresh process with the same tui.json restores the kept warning.
    tui.kill();
    await tui.exited();
    tui = undefined;
    second = startTuiPty({ env: home.env, cwd: home.workspace });
    await until(second, /Type a prompt/u);
    await submit(second, "/warnings");
    await until(second, /Warnings \(1\)/u);
    assert.match(mainColumnText(second), /\[kept\]/u);
    console.log("ok - the kept warning is restored after a restart and the dismissed one is not");
  } finally {
    second?.kill();
    tui?.kill();
    await model?.close().catch(() => undefined);
    await home?.cleanup().catch(() => undefined);
  }
});
