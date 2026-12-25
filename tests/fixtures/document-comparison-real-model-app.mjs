// Row 1329 with a real model: "Compare documents" in the real desktop app, with the configured
// keyless local provider pointing at llama.cpp's llama-server (a small local GGUF on its own
// loopback port, never Ollama's 11434; --jinja so the record_row tool call is supported). Three
// supplier offers state the same facts in different words; the model must extract them per file.
// Isolated HOME, mock keychain. Quality is measured and recorded, not assumed.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { realpathSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-session.mjs";

const GGUF = process.env.ORVLET_TEST_COMPARE_GGUF;
const SERVER = process.env.ORVLET_TEST_LLAMA_SERVER ?? "/opt/homebrew/bin/llama-server";
if (!GGUF || !existsSync(GGUF)) throw new Error("Set ORVLET_TEST_COMPARE_GGUF to a local .gguf file.");
const port = await new Promise((resolve) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port: free } = server.address();
    server.close(() => resolve(free));
  });
});
const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-compare-real-")));
const report = { base, model: GGUF.split("/").at(-1), port, checks: [], passed: false };
const repo = join(base, "procurement");
await mkdir(join(repo, "offers"), { recursive: true });
const DOCUMENTS = {
  "offers/alpha.md": "# Offer from Alpha Supplies\n\nUnit price: 12 USD per box.\nWarranty: 2 years.\nDelivery: 5 business days after the order.\n",
  "offers/beta.md": "# Beta Parts quotation\n\nEach box costs 15 USD. Beta Parts gives a three-year warranty on every box.\nWe deliver within 10 business days.\n",
  "offers/gamma.txt": "Gamma Trading - quote for boxes\nPrice: 9 USD a box. No warranty is offered on this item.\nShipping time: 2 business days.\n",
};
for (const [path, text] of Object.entries(DOCUMENTS)) await writeFile(join(repo, path), text);
for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.test"], ["config", "user.name", "T"], ["add", "."], ["commit", "-qm", "offers"]]) execFileSync("git", a, { cwd: repo });
// Expected facts, matched loosely against each extracted cell.
const EXPECTED = {
  "offers/alpha.md": { "Unit price": /\b12\b/u, Warranty: /\b2\b|two/iu, Delivery: /\b5\b|five/iu },
  "offers/beta.md": { "Unit price": /\b15\b/u, Warranty: /\b3\b|three/iu, Delivery: /\b10\b|ten/iu },
  "offers/gamma.txt": { "Unit price": /\b9\b/u, Warranty: /^$|\bno\b|none|not/iu, Delivery: /\b2\b|two/iu },
};
const COLUMNS = ["Unit price", "Warranty", "Delivery"];

const llama = spawn(SERVER, ["-m", GGUF, "--host", "127.0.0.1", "--port", String(port), "-c", "8192", "--jinja", "--offline"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
const llamaLog = [];
llama.stdout.on("data", (c) => llamaLog.push(String(c)));
llama.stderr.on("data", (c) => llamaLog.push(String(c)));
let s;
try {
  for (let i = 0; i < 480; i++) {
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
    if (ok) break;
    await delay(250);
  }
  s = await launchDesktop({
    modelPort: port,
    workspaces: [repo],
    name: "compare-real",
    watchdogMs: 500_000,
    beforeLaunch: async (fixture) => {
      const file = join(fixture.home, ".orvlet", "v2", "provider_config.json");
      const config = JSON.parse(await readFile(file, "utf8"));
      config.config.providerConfigRules.providerRules[0].config.api.baseUrl = `http://127.0.0.1:${port}/v1`;
      await writeFile(file, JSON.stringify(config));
    },
  });
  const { page } = s;
  report.step = "open dialog";
  await page.keyboard.press("Meta+K");
  await delay(400);
  await page.keyboard.type("Compare documents");
  await delay(400);
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("document-comparison-dialog");
  await dialog.waitFor();
  await dialog.locator("#document-comparison-search").fill("offers");
  for (const path of Object.keys(DOCUMENTS)) {
    const box = dialog.getByRole("checkbox", { name: `Select ${path}` });
    await box.waitFor({ timeout: 20_000 });
    await box.click();
  }
  const modelPicker = dialog.getByRole("combobox", { name: "Comparison model" });
  if (/Choose a configured model|Loading models/u.test(await modelPicker.innerText())) {
    await modelPicker.click();
    await page.getByRole("option").first().click();
  }
  report.modelLabel = (await modelPicker.innerText()).trim();
  await dialog.locator("#document-comparison-columns").fill(COLUMNS.join("\n"));
  report.step = "compare";
  const started = Date.now();
  await dialog.getByRole("button", { name: "Compare", exact: true }).click();
  await dialog.getByRole("button", { name: "Stop", exact: true }).waitFor({ timeout: 10_000 }).catch(() => {});
  await dialog.getByRole("button", { name: "Compare", exact: true }).waitFor({ timeout: 300_000 });
  report.compareSeconds = Math.round((Date.now() - started) / 1000);
  const rows = await dialog.locator("table tbody tr").evaluateAll((trs) => trs.map((tr) => Array.from(tr.querySelectorAll("td")).map((td) => td.innerText.trim())));
  report.rows = rows;
  assert.equal(rows.length, 3, "one row per document");
  let correct = 0;
  const cells = [];
  for (const row of rows) {
    const file = row[0];
    const expected = EXPECTED[file];
    assert.ok(expected, `row for a selected file: ${file}`);
    COLUMNS.forEach((column, index) => {
      const value = row[index + 1] ?? "";
      const ok = expected[column].test(value);
      cells.push({ file, column, value, ok });
      if (ok) correct += 1;
    });
  }
  report.cells = cells;
  report.correctCells = `${correct}/${cells.length}`;
  report.statuses = rows.map((row) => row[COLUMNS.length + 1]);
  await page.screenshot({ path: join(base, "comparison.png") });
  assert.ok(!report.statuses.some((status) => /fail|error|did not return/iu.test(status)), `every row was extracted: ${report.statuses}`);
  assert.ok(correct >= 7, `the real model extracted the stated facts (${report.correctCells})`);
  report.checks.push(`1329: Compare documents ran ${rows.length} extractions on the real local model (${report.model}) through the configured provider; ${report.correctCells} cells match the facts each document states`);
  report.llamaRequests = llamaLog.join("").split("\n").filter((line) => /POST \/v1\/chat\/completions|tool|grammar/u.test(line)).slice(-12);
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await s?.page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
} finally {
  await s?.close();
  try {
    process.kill(-llama.pid, "SIGTERM");
  } catch {}
  report.llamaLogTail = llamaLog.join("").split("\n").slice(-20);
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify({ ...report, llamaLogTail: undefined }, null, 1));
}
if (!report.passed) process.exitCode = 1;
