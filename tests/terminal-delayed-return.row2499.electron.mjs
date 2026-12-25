// Real Electron acceptance for row 2499 (specs/terminal-workbench.md, "Delayed Return after a pasted block").
// Run: node scripts/run-fixture-queue.mjs submit --fixture tests/terminal-delayed-return.row2499.electron.mjs ...
// The Command Editor (a sendTextToTerminal sender) runs text in a terminal whose foreground program is a raw-mode
// reader that enables bracketed paste and timestamps every stdin read. A multi-line command arrives as a paste, and
// its Return arrives at least 150 ms later in its own read; a one-line command is submitted at once.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-row2499-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { row: 2499, startedAt: new Date().toISOString(), checks: [], errors: [] };
const check = (text, detail) => {
  report.checks.push(detail === undefined ? text : { name: text, ...detail });
  console.log(`PASS ${text}`);
};
const READER = `import os, sys, time, tty, json
log = open(sys.argv[1], "a", buffering=1)
tty.setraw(0)
os.write(1, b"\\x1b[?2004h")
log.write(json.dumps({"ready": True}) + "\\n")
while True:
    data = os.read(0, 65536)
    if not data:
        break
    log.write(json.dumps({"t": time.time() * 1000, "b": data.decode("utf-8", "replace")}) + "\\n")
`;
async function waitFor(read, label, timeout = 30_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}
const model = await startScriptedModel(async () => ({ text: "Fixture title" }));
let desktop;
try {
  desktop = await launchDesktop({ modelPort: model.port, name: "row2499-delayed-return", launchTimeoutMs: 240_000, watchdogMs: 500_000 });
  const { page, home } = desktop;
  const script = join(home, "reader.py");
  const log = join(home, "reader.log");
  await writeFile(script, READER);
  await writeFile(log, "");
  const chunks = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.b !== undefined);
  await page.keyboard.press("Meta+j");
  await page.locator(".xterm").first().waitFor({ timeout: 30_000 });
  await page.getByRole("button", { name: "Terminal tools", exact: true }).first().click();
  await page.getByRole("menuitem", { name: /^Command Editor/u }).click();
  const editor = page.getByRole("textbox", { name: "Command editor", exact: true });
  await editor.waitFor();
  const run = async (text) => {
    await editor.fill(text);
    await page.getByTestId("terminal-command-editor").getByRole("button", { name: "Run", exact: true }).click();
  };
  await run(`python3 '${script}' '${log}'`);
  await waitFor(async () => (await readFile(log, "utf8")).includes('"ready"'), "reader started");
  await delay(800); // the reader's bracketed-paste request reaches xterm
  check("Reader program started in the terminal and enabled bracketed paste");

  await run("echo one\necho two");
  const multi = await waitFor(async () => {
    const all = await chunks();
    const pasteIndex = all.findIndex((c) => c.b.includes("echo one") && c.b.includes("echo two"));
    if (pasteIndex < 0) return null;
    const returnChunk = all.slice(pasteIndex + 1).find((c) => c.b === "\r");
    return returnChunk ? { paste: all[pasteIndex], ret: returnChunk } : null;
  }, "multi-line paste followed by its own Return");
  assert.match(multi.paste.b, /\x1b\[200~echo one\recho two\x1b\[201~$/u, `bracketed paste: ${JSON.stringify(multi.paste.b)}`);
  assert.ok(!multi.paste.b.endsWith("\r"), "the Return is not part of the paste read");
  const multiGap = multi.ret.t - multi.paste.t;
  assert.ok(multiGap >= 145, `Return arrived ${multiGap.toFixed(0)} ms after the paste (needs the 150 ms delay)`);
  check("Multi-line command: bracketed paste first, Return in a separate read >= 150 ms later", { gapMs: Math.round(multiGap) });

  const before = (await chunks()).length;
  await run("echo solo");
  const single = await waitFor(async () => {
    const all = (await chunks()).slice(before);
    const joined = all.map((c) => c.b).join("");
    return /echo solo(\x1b\[201~)?\r/u.test(joined) ? all : null;
  }, "one-line command submitted");
  const soloGap = single.at(-1).t - single[0].t;
  assert.ok(!single.some((c) => c.b === "\r" && single.length > 1 && c.t - single[0].t >= 100), "no delayed Return for one line");
  assert.ok(soloGap < 100, `one-line command and Return arrived within ${soloGap.toFixed(0)} ms`);
  check("One-line command is submitted at once (text and Return within 100 ms)", { reads: single.length, spanMs: Math.round(soloGap) });
  await page.screenshot({ path: join(output, "terminal.png") });
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  report.finishedAt = new Date().toISOString();
  await writeFile(join(output, "app-run.json"), JSON.stringify({ ...report, passed: report.errors.length === 0 }, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
